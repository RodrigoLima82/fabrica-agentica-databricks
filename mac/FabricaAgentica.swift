// Fábrica Agêntica — app nativo do macOS: uma janela (WebKit) para o painel local,
// com ícone no Dock, badge de "precisa de você" e menu padrão (copiar/colar, ⌘R, ⌘Q).
import Cocoa
import WebKit
import UserNotifications

let panelURL = URL(string: "http://127.0.0.1:4777/")!
let serviceLabel = "com.fabrica-agentica.server"

final class AppDelegate: NSObject, NSApplicationDelegate, WKUIDelegate, WKNavigationDelegate, WKScriptMessageHandler, UNUserNotificationCenterDelegate {
    var notificationsAllowed = false
    var window: NSWindow!
    var webView: WKWebView!
    var titleObservation: NSKeyValueObservation?
    var retryTimer: Timer?

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, error in
            // diagnóstico: `defaults read com.fabrica-agentica.app notifyStatus`
            UserDefaults.standard.set("granted=\(granted) error=\(error.map { String(describing: $0) } ?? "nil")", forKey: "notifyStatus")
            UserDefaults.standard.set(granted, forKey: "notifyGranted")
            DispatchQueue.main.async { self.notificationsAllowed = granted }
        }

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        // A página avisa o tema (claro/escuro) para a barra de título acompanhar.
        config.userContentController.add(self, name: "fabrica")
        config.userContentController.addUserScript(WKUserScript(
            source: "document.documentElement.classList.add('native-mac'); window.__fabricaNativeNotify = \(UserDefaults.standard.bool(forKey: "notifyGranted"));",
            injectionTime: .atDocumentStart, forMainFrameOnly: true))
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        webView = WKWebView(frame: .zero, configuration: config)
        webView.uiDelegate = self
        webView.navigationDelegate = self
        webView.allowsBackForwardNavigationGestures = false
        webView.setValue(false, forKey: "drawsBackground")

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1480, height: 920),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        window.title = "Fábrica Agêntica"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        applyTheme(UserDefaults.standard.string(forKey: "theme") ?? "dark")
        window.contentView = webView
        window.center()
        window.setFrameAutosaveName("FabricaAgenticaMain")
        window.makeKeyAndOrderFront(nil)

        // Badge no Dock: o título da página vira "(2) Fábrica Agêntica" quando alguém precisa de você.
        titleObservation = webView.observe(\.title, options: [.new]) { _, change in
            let title = (change.newValue ?? nil) ?? ""
            var badge: String? = nil
            if let m = title.range(of: #"^\((\d+)\)"#, options: .regularExpression) {
                badge = String(title[m]).trimmingCharacters(in: CharacterSet(charactersIn: "()"))
            }
            NSApp.dockTile.badgeLabel = badge
        }

        showLoading()
        ensureService()
        loadWhenReady(attempt: 0)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    // MARK: tema

    func applyTheme(_ theme: String) {
        let light = theme == "light"
        window.appearance = NSAppearance(named: light ? .aqua : .darkAqua)
        window.backgroundColor = light
            ? NSColor(red: 1, green: 1, blue: 1, alpha: 1)
            : NSColor(red: 0.102, green: 0.114, blue: 0.145, alpha: 1)
        UserDefaults.standard.set(theme, forKey: "theme")
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any] else { return }
        if let theme = body["theme"] as? String { applyTheme(theme) }
        if let reqId = body["pickFolder"] as? String { pickFolder(reqId) }
        if let n = body["notify"] as? [String: Any] {
            notify(title: n["title"] as? String ?? "Fábrica Agêntica", body: n["body"] as? String ?? "", agentKey: n["agentKey"] as? String)
        }
    }

    // MARK: escolher pasta (Pasta de trabalho)

    func pickFolder(_ reqId: String) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = true
        panel.prompt = "Escolher"
        panel.message = "Escolha a pasta de trabalho do agente"
        panel.beginSheetModal(for: window) { r in
            let path = r == .OK ? (panel.url?.path ?? "") : ""
            let payload: [String: String] = ["id": reqId, "path": path]
            if let data = try? JSONSerialization.data(withJSONObject: payload), let json = String(data: data, encoding: .utf8) {
                self.webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('fabrica-folder', { detail: \(json) }))")
            }
        }
    }

    // MARK: notificações ("tocaram o sino")

    func notify(title: String, body: String, agentKey: String?) {
        guard notificationsAllowed else {
            // Sem permissão para o app: usa a notificação do sistema.
            let esc = { (s: String) in s.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") }
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
            p.arguments = ["-e", "display notification \"\(esc(body))\" with title \"Fábrica Agêntica\" subtitle \"\(esc(title))\" sound name \"Glass\""]
            try? p.run()
            return
        }
        let c = UNMutableNotificationContent()
        c.title = title
        c.body = body
        c.sound = .default
        if let k = agentKey { c.userInfo = ["agentKey": k] }
        let id = "\(agentKey ?? "fabrica")-\(Date().timeIntervalSince1970)"
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: c, trigger: nil))
    }

    // Mostra o aviso mesmo com o app em primeiro plano.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound, .list])
    }

    // Clicou na notificação: traz o app para frente e abre o agente.
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        if let key = response.notification.request.content.userInfo["agentKey"] as? String,
           let data = try? JSONSerialization.data(withJSONObject: [key]),
           let arr = String(data: data, encoding: .utf8) {
            webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent('fabrica-open', { detail: \(arr)[0] }))")
        }
        completionHandler()
    }

    // MARK: serviço

    func ensureService() {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        p.arguments = ["kickstart", "gui/\(getuid())/\(serviceLabel)"]
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        try? p.run()
    }

    func loadWhenReady(attempt: Int) {
        var req = URLRequest(url: panelURL.appendingPathComponent("api/bootstrap"))
        req.timeoutInterval = 1
        URLSession.shared.dataTask(with: req) { [weak self] _, resp, _ in
            DispatchQueue.main.async {
                guard let self else { return }
                if (resp as? HTTPURLResponse)?.statusCode == 200 {
                    // Sem cache: o painel muda com o serviço; o app sempre carrega a versão atual.
                    self.webView.load(URLRequest(url: panelURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30))
                } else if attempt < 60 {
                    if attempt == 8 { self.ensureService() }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { self.loadWhenReady(attempt: attempt + 1) }
                } else {
                    self.showError()
                }
            }
        }.resume()
    }

    func page(_ body: String) -> String {
        """
        <html><body style="margin:0;height:100vh;display:grid;place-items:center;background:#14161c;color:#e6e9ef;
        font:15px -apple-system,sans-serif;text-align:center">\(body)</body></html>
        """
    }

    func showLoading() {
        webView.loadHTMLString(page("<div><div style='font-size:52px'>🏭</div><p>Ligando a Fábrica…</p></div>"), baseURL: nil)
    }

    func showError() {
        webView.loadHTMLString(page("""
        <div><div style='font-size:52px'>🏭</div><p>Não consegui falar com o serviço da Fábrica.</p>
        <p style='color:#9aa3b5;font-size:13px'>Veja o log em ~/.fabrica/logs/server.log<br>ou rode <code>npm run mac:status</code> na pasta do projeto.</p>
        <p><a href='#' onclick='location.reload()' style='color:#fbb315'>Tentar de novo (⌘R)</a></p></div>
        """), baseURL: nil)
    }

    @objc func reloadPanel(_ sender: Any?) {
        if webView.url?.host == "127.0.0.1" { webView.reload() } else { showLoading(); ensureService(); loadWhenReady(attempt: 0) }
    }

    @objc func openInBrowser(_ sender: Any?) { NSWorkspace.shared.open(panelURL) }

    // MARK: navegação: links externos abrem no navegador padrão

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let url = action.request.url, let host = url.host, host != "127.0.0.1", host != "localhost", url.scheme?.hasPrefix("http") == true {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url { NSWorkspace.shared.open(url) }
        return nil
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }

    // MARK: diálogos JS (confirm/alert/prompt) e upload de arquivo

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = NSAlert()
        a.messageText = message
        a.addButton(withTitle: "OK")
        a.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = NSAlert()
        a.messageText = message
        a.addButton(withTitle: "Confirmar")
        a.addButton(withTitle: "Cancelar")
        a.beginSheetModal(for: window) { r in completionHandler(r == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let a = NSAlert()
        a.messageText = prompt
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 24))
        field.stringValue = defaultText ?? ""
        a.accessoryView = field
        a.addButton(withTitle: "OK")
        a.addButton(withTitle: "Cancelar")
        a.beginSheetModal(for: window) { r in completionHandler(r == .alertFirstButtonReturn ? field.stringValue : nil) }
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = false
        panel.beginSheetModal(for: window) { r in completionHandler(r == .OK ? panel.urls : nil) }
    }

    // MARK: menu (sem o menu Editar, ⌘C/⌘V não funcionam num WKWebView)

    func buildMenu() {
        let main = NSMenu()

        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Sobre a Fábrica Agêntica", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Abrir no navegador", action: #selector(openInBrowser(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Ocultar Fábrica Agêntica", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Encerrar Fábrica Agêntica", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        main.addItem(appItem)

        let editItem = NSMenuItem()
        let edit = NSMenu(title: "Editar")
        edit.addItem(withTitle: "Desfazer", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = edit.addItem(withTitle: "Refazer", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        edit.addItem(withTitle: "Recortar", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copiar", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Colar", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Selecionar tudo", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        main.addItem(editItem)

        let viewItem = NSMenuItem()
        let view = NSMenu(title: "Visualizar")
        view.addItem(withTitle: "Recarregar", action: #selector(reloadPanel(_:)), keyEquivalent: "r")
        let fs = view.addItem(withTitle: "Tela cheia", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fs.keyEquivalentModifierMask = [.command, .control]
        viewItem.submenu = view
        main.addItem(viewItem)

        let winItem = NSMenuItem()
        let win = NSMenu(title: "Janela")
        win.addItem(withTitle: "Minimizar", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        win.addItem(withTitle: "Fechar", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        winItem.submenu = win
        main.addItem(winItem)
        NSApp.windowsMenu = win

        NSApp.mainMenu = main
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
