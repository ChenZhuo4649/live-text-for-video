// livetext-ocr.swift
// Chrome 无感实况文本 —— OCR 后端（借 macOS Vision 框架，与 Safari 实况文本同一引擎）
//
// 用法：
//   livetext-ocr <图片> [--langs=ja-JP,zh-Hans,en-US] [--fast]   识别，结果以 JSON 打到 stdout
//   livetext-ocr draw <图片> <json> [-o <输出图>]                把识别框画到图上，肉眼校验坐标准不准
//   livetext-ocr langs                                           列出本机 Vision 支持的所有识别语言
//   livetext-ocr  （无参数）                                       Native Messaging stdio 模式（第 2 批实现）
//
// 坐标约定：输出的是 Vision 的归一化坐标，原点在左下，与 AppKit / CGContext 一致，无需翻转。

import Foundation
import ImageIO
import Vision
import Darwin
import os

// 浏览器意外关闭管道时不要触发 SIGPIPE 崩溃报告
signal(SIGPIPE, SIG_IGN)

// 调试日志：双通道 ① 系统日志（`log show`）② ~/Library/Logs/livetext-host.log（带 256KB 自动轮转）。
// 不再往二进制同目录写 stdio.log，避免污染工作目录和无限膨胀。
let hostLogger = Logger(subsystem: "com.livetext.videoocr", category: "host")
let hostLogPath: String = (NSHomeDirectory() as NSString)
    .appendingPathComponent("Library/Logs/livetext-host.log")
let maxLogBytes: UInt64 = 256 * 1024
let verboseFileLog: Bool = ProcessInfo.processInfo.environment["LIVETEXT_DEBUG"] == "1"

func appendBoundedLog(_ s: String) {
    let line = "[\(Date())] \(s)\n"
    guard let data = line.data(using: .utf8) else { return }
    let fm = FileManager.default
    if let attrs = try? fm.attributesOfItem(atPath: hostLogPath),
       let size = attrs[.size] as? UInt64,
       size > maxLogBytes {
        let oldPath = hostLogPath + ".old"
        try? fm.removeItem(atPath: oldPath)
        try? fm.moveItem(atPath: hostLogPath, toPath: oldPath)
    }
    if let fh = FileHandle(forWritingAtPath: hostLogPath) {
        fh.seekToEndOfFile()
        try? fh.write(contentsOf: data)
        try? fh.close()
    } else {
        try? data.write(to: URL(fileURLWithPath: hostLogPath))
    }
}

func trace(_ s: String) {
    hostLogger.log("\(s, privacy: .public)")
    if verboseFileLog { appendBoundedLog(s) }
}

func logEvent(_ s: String) {
    hostLogger.log("\(s, privacy: .public)")
    appendBoundedLog(s)
}

trace("① 进程启动 pid=\(ProcessInfo.processInfo.processIdentifier) argv=\(CommandLine.arguments)")

// MARK: - 数据结构

struct Line: Codable {
    let text: String
    let x: Double
    let y: Double
    let w: Double
    let h: Double
    let conf: Double
}

struct ImgSize: Codable {
    let w: Int
    let h: Int
}

struct OcrResult: Codable {
    let ok: Bool
    let image: ImgSize
    let langs: [String]
    let elapsed_ms: Int
    let count: Int
    let lines: [Line]
    let error: String?
}

// Vision 的 completion handler 标了 @Sendable，用这个盒子收集结果以通过并发检查
final class LineBox: @unchecked Sendable {
    var lines: [Line] = []
}

// MARK: - 基础工具

func loadCGImage(_ path: String) -> CGImage? {
    let expanded = (path as NSString).expandingTildeInPath
    let url = URL(fileURLWithPath: expanded)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
    return CGImageSourceCreateImageAtIndex(src, 0, nil)
}

func stderr(_ s: String) {
    guard let data = s.data(using: .utf8) else { return }
    _ = writeAll(STDERR_FILENO, data)
}

// MARK: - OCR

/// 返回 (识别结果, 错误信息)。error 非 nil 表示**识别过程本身失败了**，
/// 与「识别成功但画面里确实没有文字」是两回事 —— 调用方必须区别对待。
///
/// 以前这里只把错误打到 stderr 就继续往下走，于是 Vision 一旦抛错，
/// 上层的表现就是「画面里没有识别到文字」。用户看到的是"没字"，
/// 真实原因是"识别失败了"，两者排查方向完全相反，纯粹是被这个签名吃掉的。
func runOCR(_ cg: CGImage, langs: [String], fast: Bool) -> (lines: [Line], error: String?) {
    let box = LineBox()

    let req = VNRecognizeTextRequest { request, _ in
        guard let obs = request.results as? [VNRecognizedTextObservation] else { return }
        for o in obs {
            guard let cand = o.topCandidates(1).first else { continue }
            let b = o.boundingBox
            box.lines.append(Line(text: cand.string,
                                  x: Double(b.origin.x),
                                  y: Double(b.origin.y),
                                  w: Double(b.size.width),
                                  h: Double(b.size.height),
                                  conf: Double(cand.confidence)))
        }
    }
    req.recognitionLevel = fast ? .fast : .accurate

    // langs 传 ["auto"] 时交给 Vision 自己判断语言（最接近 Safari 实况文本的行为）。
    // 否则用显式指定的语言列表 —— 中日语言包互斥，同时给会让中文被日化。
    if langs.count == 1 && langs[0].lowercased() == "auto" {
        req.automaticallyDetectsLanguage = true
    } else {
        req.recognitionLanguages = langs
    }
    req.usesLanguageCorrection = true

    let handler = VNImageRequestHandler(cgImage: cg, options: [:])
    do {
        try handler.perform([req])
    } catch {
        // 把 NSError 的域 / 码带上：只给 localizedDescription 的话，
        // 同一个「识别失败」在日志里分不清是内存不足、语言包缺失还是图坏了。
        let ns = error as NSError
        let msg = "Vision 识别失败（\(ns.domain) #\(ns.code)）：\(error.localizedDescription)"
        return ([], msg)
    }

    // ⚠️ 不要把结果再排序一遍 —— Vision 的原始顺序**已经是按文本块（栏）组织的阅读顺序**。
    //
    // 实测（2026-10-08，四张不同版面的图：多栏 App 界面 / 整屏桌面 / GitHub issue 页 / 终端）：
    //   Vision 输出天然分成若干块，每块是一栏（或一个独立文字区域），
    //   块内按 y 递增、块间按栏从左到右。Mac「实况文本」用的就是这套顺序。
    //
    // 曾经这里做过一次「全局按 y 排序」（abs(a.y-b.y) > 0.012 才换 x 比），结果是灾难：
    //   多栏画面里三栏的行 y 本就交错 ⇒ 块被打散成逐行交错 ⇒ 渲染进 DOM 后
    //   「DOM 顺序 ≠ 视觉分栏」；而浏览器原生 Selection **只按 DOM 顺序**取范围，
    //   ⇒ 从右栏往下拖选，会把 DOM 上夹在中间的另一栏零散文字一起选中（串栏）。
    return (box.lines, nil)
}

// MARK: - 画框校验

func drawBoxes(_ cg: CGImage, _ lines: [Line], out outPath: String) {
    let W = cg.width
    let H = cg.height

    guard let ctx = CGContext(data: nil,
                              width: W,
                              height: H,
                              bitsPerComponent: 8,
                              bytesPerRow: 0,
                              space: CGColorSpaceCreateDeviceRGB(),
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
        stderr("无法创建绘图上下文\n")
        return
    }

    ctx.draw(cg, in: CGRect(x: 0, y: 0, width: W, height: H))
    ctx.setLineWidth(max(2.0, Double(W) / 500.0))

    for l in lines {
        // 高置信度画红框；低置信度画琥珀色框，一眼看出"这行可能不准"
        if l.conf < 0.5 {
            ctx.setStrokeColor(CGColor(red: 1.0, green: 0.72, blue: 0.10, alpha: 1.0))
        } else {
            ctx.setStrokeColor(CGColor(red: 1.0, green: 0.23, blue: 0.19, alpha: 1.0))
        }
        let r = CGRect(x: CGFloat(l.x) * CGFloat(W),
                       y: CGFloat(l.y) * CGFloat(H),
                       width: CGFloat(l.w) * CGFloat(W),
                       height: CGFloat(l.h) * CGFloat(H))
        ctx.stroke(r)
    }

    guard let outImg = ctx.makeImage() else {
        stderr("无法生成输出图\n")
        return
    }
    let url = URL(fileURLWithPath: (outPath as NSString).expandingTildeInPath)
    guard let dest = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil) else {
        stderr("无法写入 \(outPath)\n")
        return
    }
    CGImageDestinationAddImage(dest, outImg, nil)
    CGImageDestinationFinalize(dest)
}

// MARK: - Native Messaging stdio 模式
//
// Chrome 通过 stdin/stdout 与本进程通信，协议为：
//   4 字节小端长度前缀 + UTF-8 JSON 正文
// 关键：stdout 是协议通道，任何日志都必须走 stderr，否则协议会被污染。

func cgImageFromData(_ data: Data) -> CGImage? {
    guard let src = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
    return CGImageSourceCreateImageAtIndex(src, 0, nil)
}

/// 从 stdin 精确读 count 字节；遇到 EINTR 自动重试，EOF 或出错返回 nil
func readExact(_ count: Int) -> Data? {
    var buf = [UInt8](repeating: 0, count: count)
    var got = 0
    while got < count {
        let n = read(STDIN_FILENO, &buf[got], count - got)
        if n < 0 {
            if errno == EINTR { continue }
            return nil
        }
        if n == 0 { return nil }
        got += n
    }
    return Data(buf)
}

func writeAll(_ fd: Int32, _ data: Data) -> Bool {
    return data.withUnsafeBytes { raw in
        guard let base = raw.baseAddress else { return true }
        var sent = 0
        while sent < data.count {
            let n = write(fd, base.advanced(by: sent), data.count - sent)
            if n < 0 {
                if errno == EINTR { continue }
                return false
            }
            if n == 0 { return false }
            sent += n
        }
        return true
    }
}

func readMessage() -> [String: Any]? {
    guard let header = readExact(4) else { return nil }
    let b = [UInt8](header)
    // 手动拼字节，避免依赖内存对齐
    let len = UInt32(b[0]) | (UInt32(b[1]) << 8) | (UInt32(b[2]) << 16) | (UInt32(b[3]) << 24)
    guard len > 0, len <= 64 * 1024 * 1024 else { return nil }
    guard let body = readExact(Int(len)) else { return nil }
    return (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
}

// Chrome Native Messaging 后端回包硬上限为 1 MB
let maxNativeResponseBytes = 1_000_000
// 防止高压缩畸形图解码后 OOM
let maxImageEdgePx = 8192
let maxImagePixels = 32_000_000

func sanitizeFinite(_ v: Double) -> Double {
    return v.isFinite ? v : 0.0
}

@discardableResult
func sendMessage(_ obj: [String: Any]) -> Bool {
    guard JSONSerialization.isValidJSONObject(obj),
          let data = try? JSONSerialization.data(withJSONObject: obj) else {
        return false
    }
    if data.count > maxNativeResponseBytes {
        let errObj: [String: Any] = ["ok": false, "error": "OCR 结果超过 Native Messaging 1MB 回包上限"]
        guard let errData = try? JSONSerialization.data(withJSONObject: errObj) else { return false }
        var errLen = UInt32(errData.count).littleEndian
        let errHdr = Data(bytes: &errLen, count: 4)
        return writeAll(STDOUT_FILENO, errHdr) && writeAll(STDOUT_FILENO, errData)
    }
    var len = UInt32(data.count).littleEndian
    let header = Data(bytes: &len, count: 4)
    return writeAll(STDOUT_FILENO, header) && writeAll(STDOUT_FILENO, data)
}

// 热路径仅写轻量 os.Logger（零同步磁盘 I/O）；仅生命周期/错误或开启 LIVETEXT_DEBUG=1 时落盘
func dbg(_ s: String) {
    hostLogger.log("\(s, privacy: .public)")
    if verboseFileLog { appendBoundedLog(s) }
}

func runStdioMode() {
    logEvent("stdio 模式启动 pid=\(ProcessInfo.processInfo.processIdentifier)")

    // 每次请求包裹在独立的 autoreleasepool 中，立即回收 JSONSerialization / Vision / CoreML 的自动释放对象，
    // 防止常驻进程在连续 OCR 期间内存持续上涨。
    while true {
        let shouldContinue: Bool = autoreleasepool {
            guard let msg = readMessage() else { return false }

            if (msg["ping"] as? Bool) == true {
                return sendMessage(["ok": true, "pong": true])
            }

            let rawLangs = msg["langs"] as? [String]
            let langs = (rawLangs?.isEmpty == false) ? rawLangs! : ["auto"]
            dbg("收到消息 langs=\(langs)")

            guard let b64 = msg["png"] as? String,
                  let pngData = Data(base64Encoded: b64),
                  let cg = cgImageFromData(pngData) else {
                logEvent("图片解码失败")
                return sendMessage(["ok": false, "error": "缺少 png 字段，或图片解码失败"])
            }

            if cg.width <= 0 || cg.height <= 0
                || cg.width > maxImageEdgePx || cg.height > maxImageEdgePx
                || cg.width * cg.height > maxImagePixels {
                logEvent("图片尺寸超限 \(cg.width)x\(cg.height)")
                return sendMessage(["ok": false, "error": "图片尺寸超过安全上限（\(cg.width)x\(cg.height)）"])
            }

            dbg("收到图片 \(pngData.count) 字节 \(cg.width)x\(cg.height)")

            let t0 = Date()
            let (lines, ocrErr) = runOCR(cg, langs: langs, fast: false)
            let ms = Int(Date().timeIntervalSince(t0) * 1000)

            // ⚠️ 识别失败必须回 ok:false，不能回 ok:true + 空行。
            //    否则上层只能看到「0 行」，再被翻译成「画面里没有识别到文字」，
            //    —— 用户会以为是自己截的那帧没字，其实是 Vision 根本没跑成功。
            if let e = ocrErr {
                logEvent("Vision 失败: \(e)")
                return sendMessage(["ok": false, "elapsed_ms": ms, "error": e])
            }

            dbg("识别完成 \(lines.count) 行 \(ms)ms")

            let ok = sendMessage([
                "ok": true,
                "elapsed_ms": ms,
                "count": lines.count,
                "lines": lines.map {
                    ["text": $0.text,
                     "x": sanitizeFinite($0.x),
                     "y": sanitizeFinite($0.y),
                     "w": sanitizeFinite($0.w),
                     "h": sanitizeFinite($0.h),
                     "conf": sanitizeFinite($0.conf)] as [String: Any]
                }
            ])
            if !ok {
                logEvent("stdout 写入失败（浏览器已断开）")
                return false
            }
            dbg("已回复")
            return true
        }
        if !shouldContinue { break }
    }

    logEvent("stdin EOF 或连接关闭，退出")
}

// MARK: - 参数

func parseLangs(_ args: [String]) -> [String] {
    for a in args where a.hasPrefix("--langs=") {
        let v = String(a.dropFirst("--langs=".count))
        let list = v.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        if !list.isEmpty { return list }
    }
    // 默认值经真实截图实测选定（见 PoC-结果报告.md）：
    // 中日语言包互斥 —— 一旦同时给出，中文会被日化成繁体/日文汉字变体（师→姉、试→試、给→給、这→汶），
    // 且耗时翻近一倍。故默认只用 zh-Hans,en-US；看日文内容请显式 --langs=ja-JP,en-US
    // 默认交给 Vision 自动检测语言 —— 最接近 Safari 实况文本的行为。
    // 实测：同一张日文试卷画面，['zh-Hans','en-US'] 只识别 11 行，auto 能识别 44 行。
    return ["auto"]
}

func usage() {
    print("""
    livetext-ocr —— macOS Vision OCR（与 Safari 实况文本同一引擎）

      livetext-ocr <图片> [--langs=ja-JP,zh-Hans,en-US] [--min-conf=0.5] [--fast]
          识别图片，JSON 结果打到 stdout
          警告：--fast 快约 3 倍，但中日文会识别崩坏，且 conf 恒为 0.5 不可用

      livetext-ocr draw <图片> <json> [-o <输出图>]
          把 JSON 里的识别框画回图上，用于肉眼校验坐标

      livetext-ocr langs
          列出本机 Vision 支持的语言

      livetext-ocr
          （无参数）Native Messaging stdio 模式
    """)
}

// MARK: - 主流程

let args = Array(CommandLine.arguments.dropFirst())
trace("② 解析参数 count=\(args.count) args=\(args)")

// 浏览器拉起的 Native Messaging 模式：无参数，或 Chrome 传入 chrome-extension://<id>/ / --parent-window=...
if args.isEmpty
    || args[0].hasPrefix("chrome-extension://")
    || args[0].hasPrefix("--parent-window") {
    trace("③ 浏览器拉起，进入 stdio 模式")
    runStdioMode()
    exit(0)
}

let cmd = args[0]

trace("③ 作为命令行工具运行，cmd=\(cmd)")

switch cmd {
case "-h", "--help", "help":
    usage()
    exit(0)

case "langs":
    let langReq = VNRecognizeTextRequest()
    langReq.recognitionLevel = .accurate
    langReq.revision = VNRecognizeTextRequestRevision3
    if let langs = try? langReq.supportedRecognitionLanguages() {
        print(langs.joined(separator: "\n"))
    } else {
        stderr("取语言列表失败\n")
        exit(1)
    }
    exit(0)

case "draw":
    guard args.count >= 3 else {
        stderr("用法: livetext-ocr draw <图片> <json> [-o <输出图>]\n")
        exit(1)
    }
    let imgPath = args[1]
    let jsonPath = args[2]
    var outPath = "boxes.png"
    if let i = args.firstIndex(of: "-o"), i + 1 < args.count {
        outPath = args[i + 1]
    }

    guard let cg = loadCGImage(imgPath) else {
        stderr("读不到图片: \(imgPath)\n")
        exit(1)
    }
    guard let data = FileManager.default.contents(atPath: (jsonPath as NSString).expandingTildeInPath) else {
        stderr("读不到 JSON: \(jsonPath)\n")
        exit(1)
    }

    struct Wrapper: Codable {
        let lines: [Line]
    }
    guard let wrapped = try? JSONDecoder().decode(Wrapper.self, from: data) else {
        stderr("JSON 解析失败\n")
        exit(1)
    }

    drawBoxes(cg, wrapped.lines, out: outPath)
    print("已输出: \(outPath)")
    exit(0)

default:
    // 把第一个参数当图片路径
    let imgPath = cmd
    guard let cg = loadCGImage(imgPath) else {
        stderr("读不到图片: \(imgPath)\n")
        usage()
        exit(1)
    }

    let langs = parseLangs(args)
    let fast = args.contains("--fast")

    // 置信度下限。注意：只有 accurate 模式的 conf 有区分度，fast 模式的 conf 恒为 0.5，此参数形同虚设
    var minConf = 0.0
    for a in args where a.hasPrefix("--min-conf=") {
        if let v = Double(a.dropFirst("--min-conf=".count)) { minConf = v }
    }

    let t0 = Date()
    let (allLines, ocrErr) = runOCR(cg, langs: langs, fast: fast)
    if let e = ocrErr {
        stderr(e + "\n")
        exit(1)
    }
    var lines = allLines
    let rawCount = lines.count
    if minConf > 0 {
        lines = lines.filter { $0.conf >= minConf }
    }
    let ms = Int(Date().timeIntervalSince(t0) * 1000)
    if minConf > 0 && rawCount != lines.count {
        stderr("置信度过滤 --min-conf=\(minConf)：丢弃 \(rawCount - lines.count) 行低置信度结果\n")
    }

    let res = OcrResult(ok: true,
                        image: ImgSize(w: cg.width, h: cg.height),
                        langs: langs,
                        elapsed_ms: ms,
                        count: lines.count,
                        lines: lines,
                        error: nil)

    let enc = JSONEncoder()
    enc.outputFormatting = [.prettyPrinted, .withoutEscapingSlashes]
    if let out = try? enc.encode(res), let s = String(data: out, encoding: .utf8) {
        print(s)
    }

    stderr("模式=\(fast ? "fast" : "accurate")  语言=\(langs.joined(separator: ","))  识别 \(lines.count) 行  耗时 \(ms) ms\n")
    exit(0)
}
