package com.budgetcents.app.ui

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.view.ContextThemeWrapper
import android.webkit.*
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.budgetcents.app.MainActivity
import com.budgetcents.app.MileageService
import com.budgetcents.app.Store
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import org.json.JSONArray
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

private fun Uri.sameOrigin(origin: Uri) = scheme == origin.scheme && host.equals(origin.host, true) && effectivePort() == origin.effectivePort()
private fun Uri.effectivePort() = if (port >= 0) port else if (scheme == "https") 443 else 80
private fun Uri.isMarket() = path == "/stocks-crypto" || path.orEmpty().startsWith("/stocks-crypto/")
private fun WebView.isMileagePage(origin: Uri): Boolean {
    val page = url?.let(Uri::parse) ?: return false
    return page.scheme == "https" && page.sameOrigin(origin) && page.path == "/mileage"
}
private fun external(activity: Activity, uri: Uri) {
    if (uri.scheme !in setOf("https", "http", "mailto", "tel")) return
    runCatching { activity.startActivity(Intent(Intent.ACTION_VIEW, uri)) }.onFailure {
        Toast.makeText(activity, "No app is available to open this link.", Toast.LENGTH_LONG).show()
    }
}

private class PackagedSuite(private val context: Context, val origin: Uri) {
    private val catalog = DeviceCatalog(context)
    private val staticFiles = context.assets.list("suite").orEmpty().toSet() +
        context.assets.list("suite/assets").orEmpty().map { "assets/$it" }
    private val shell = context.assets.open("suite/index.html").bufferedReader().use { it.readText() }
        .replace("<html lang=\"en\">", "<html lang=\"en\" data-budget-device=\"1\">").toByteArray()
    private val headers = mapOf("Cache-Control" to "no-store", "X-Content-Type-Options" to "nosniff",
        "Content-Security-Policy" to "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self' data:; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")

    fun intercept(request: WebResourceRequest): WebResourceResponse? {
        val uri=request.url
        val path=uri.path.orEmpty()
        if (!uri.sameOrigin(origin)) return deviceResponse("text/plain",403,byteArrayOf())
        if (request.isForMainFrame) {
            if (request.method!="GET" || path.startsWith("/api/") || path.startsWith("/_device/") || uri.isMarket())
                return deviceResponse("text/plain",403,byteArrayOf())
            return deviceResponse("text/html",200,shell,headers)
        }
        if (path.startsWith("/api/")) return null
        if (request.method!="GET") return deviceResponse("text/plain",403,byteArrayOf())
        if (path=="/_device/catalog") return catalog.lookup(uri)
        val name=path.removePrefix("/")
        if (name !in staticFiles || name=="index.html" || name=="assets") return deviceResponse("text/plain",404,byteArrayOf())
        val mime=when(name.substringAfterLast('.')) {
            "js"->"application/javascript"; "css"->"text/css"; "png"->"image/png"; "svg"->"image/svg+xml"
            "json"->"application/json"; "ico"->"image/x-icon"; "webmanifest"->"application/manifest+json"; else->"application/octet-stream"
        }
        return WebResourceResponse(mime, if(mime in setOf("application/javascript","text/css")) "UTF-8" else null,context.assets.open("suite/$name"))
    }
}

private data class Export(val name:String, val mime:String, val path:String?=null, val text:String?=null)
internal fun copyApiFile(store: Store, path: String, destination: File, owner: String) {
    check(store.userId == owner)
    val target=Uri.parse(path)
    require(!target.isAbsolute && target.authority==null && target.path.orEmpty().startsWith("/api/") && ".." !in target.pathSegments)
    val conn=URL(store.baseUrl+path).openConnection() as HttpURLConnection
    try {
        conn.instanceFollowRedirects=false; conn.connectTimeout=12000; conn.readTimeout=90000
        conn.setRequestProperty("Authorization","Bearer "+requireNotNull(store.token))
        require(conn.responseCode in 200..299)
        conn.inputStream.use { input->destination.outputStream().use { input.copyTo(it) } }
    } finally { conn.disconnect() }
    check(store.userId == owner)
}
private fun saveExport(context:Context, store:Store, source:Export, destination:Uri, owner:String) {
    check(store.userId==owner)
    val temporary=File.createTempFile("budget-export-", ".tmp",context.cacheDir)
    try {
        if (source.path!=null) {
            copyApiFile(store, source.path, temporary, owner)
        } else temporary.writeText(requireNotNull(source.text))
        check(store.userId==owner)
        requireNotNull(context.contentResolver.openOutputStream(destination,"wt")).use { out->temporary.inputStream().use { it.copyTo(out) } }
    } finally { temporary.delete() }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
internal fun SuiteWorkspace(
    activity: MainActivity, store: Store, initialPath: String, appearance: String, dark: Boolean,
    onAppearance: (String) -> Unit, onTools: () -> Unit, onSignedOut: () -> Unit, onHousehold: (String) -> Unit,
) {
    val origin=remember(store.baseUrl) { Uri.parse(store.baseUrl) }
    val owner=store.userId.orEmpty()
    val scope=rememberCoroutineScope()
    var issue by remember { mutableStateOf("") }
    var market by rememberSaveable { mutableStateOf<String?>(null) }
    var receiptPdf by remember { mutableStateOf<String?>(null) }
    var savedPath by rememberSaveable { mutableStateOf(initialPath) }
    var canBack by remember { mutableStateOf(false) }
    var marketBack by remember { mutableStateOf(false) }
    var refresh by remember { mutableIntStateOf(0) }
    val suite=remember { arrayOfNulls<WebView>(1) }
    val charts=remember { arrayOfNulls<WebView>(1) }
    val hostPort=remember { arrayOfNulls<WebMessagePort>(1) }
    val pendingFile=remember { arrayOfNulls<ValueCallback<Array<Uri>>>(1) }
    val pendingExport=remember { arrayOfNulls<Export>(1) }
    val signedOut by rememberUpdatedState(onSignedOut)
    val showTools by rememberUpdatedState(onTools)
    val chooseHouse by rememberUpdatedState(onHousehold)
    val changeAppearance by rememberUpdatedState(onAppearance)
    val currentAppearance by rememberUpdatedState(
        JSONObject().put("kind", "budget-device-appearance").put("mode", appearance).put("dark", dark),
    )
    val background = MaterialTheme.colorScheme.background.toArgb()
    LaunchedEffect(appearance, dark) {
        hostPort[0]?.postMessage(WebMessage(currentAppearance.toString()))
    }
    fun message(text:String) = Toast.makeText(activity,text,Toast.LENGTH_LONG).show()
    fun reportMileage(error: String? = null) {
        val household = store.householdId ?: return
        if (store.userId != owner || suite[0]?.isMileagePage(origin) != true) return
        val status = JSONObject().put("kind", "budget-device-mileage")
            .put("running", MileageService.runningScope == (owner to household))
            .put("trips", store.mileageDrafts(owner, household))
            .put("error", error ?: MileageService.error ?: "")
        hostPort[0]?.postMessage(WebMessage(status.toString()))
    }
    fun startBackgroundMileage() {
        val household = store.householdId ?: return
        if (store.userId != owner || suite[0]?.isMileagePage(origin) != true) return
        val intent = Intent(activity, MileageService::class.java).putExtra("owner", owner).putExtra("household", household)
        runCatching { activity.startForegroundService(intent) }
            .onFailure { reportMileage("Open Mileage on your phone before starting trip detection.") }
    }
    val backgroundMileagePermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { grants ->
        if (grants[Manifest.permission.ACCESS_FINE_LOCATION] == true) startBackgroundMileage()
        else reportMileage("Allow precise Android location to detect trips.")
    }
    val locationPrompt = remember { arrayOfNulls<Pair<String, GeolocationPermissions.Callback>>(1) }
    val locationPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { grants ->
        val pending = locationPrompt[0]
        locationPrompt[0] = null
        pending?.let { (source, callback) ->
            callback.invoke(source,
                grants[Manifest.permission.ACCESS_FINE_LOCATION] == true && suite[0]?.isMileagePage(origin) == true && store.userId == owner, false)
        }
    }
    fun cancelLocationPrompt() {
        locationPrompt[0]?.let { (source, callback) -> callback.invoke(source, false, false) }
        locationPrompt[0] = null
    }
    val pick=rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val files = if (result.resultCode == Activity.RESULT_OK) {
            result.data?.clipData?.let { clip -> Array(clip.itemCount) { clip.getItemAt(it).uri } }
                ?: WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
        } else null
        pendingFile[0]?.onReceiveValue(files?.filter { it.scheme=="content" }?.toTypedArray());pendingFile[0]=null
    }
    val save=rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val export=pendingExport[0]; pendingExport[0]=null
        val target=result.data?.data
        if(export!=null && target?.scheme=="content" && result.resultCode==Activity.RESULT_OK) scope.launch {
            try { withContext(Dispatchers.IO) { saveExport(activity,store,export,target,owner) };message("File saved.") }
            catch (_:Exception) {message("The file could not be saved. Try the export again.")}
        }
    }
    fun export(data:JSONObject) {
        if(pendingExport[0]!=null)return
        val name=data.optString("name").substringAfterLast('/').substringAfterLast('\\').take(160).ifBlank{"budget-export"}
        val mime=when(name.substringAfterLast('.').lowercase()){"csv"->"text/csv";"json"->"application/json";"pdf"->"application/pdf";"png"->"image/png";"jpg","jpeg"->"image/jpeg";else->"application/octet-stream"}
        val item=if(data.optString("action")=="download") Export(name,mime,path=data.getString("path")) else Export(name,mime,text=data.getString("text").take(150000))
        pendingExport[0]=item
        runCatching { save.launch(Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(mime).putExtra(Intent.EXTRA_TITLE,name)) }
            .onFailure { pendingExport[0]=null;message("No file picker is available.") }
    }
    fun configure(view:WebView) {
        view.settings.apply { javaScriptEnabled=true;domStorageEnabled=true;allowFileAccess=false;allowContentAccess=false
            mixedContentMode=WebSettings.MIXED_CONTENT_NEVER_ALLOW;setSupportMultipleWindows(false);javaScriptCanOpenWindowsAutomatically=false }
        CookieManager.getInstance().setAcceptThirdPartyCookies(view,false)
        view.webChromeClient=object:WebChromeClient() {
            override fun onGeolocationPermissionsShowPrompt(source: String, callback: GeolocationPermissions.Callback) {
                if (!Uri.parse(source).sameOrigin(origin) || !view.isMileagePage(origin) || store.userId != owner || locationPrompt[0] != null) {
                    callback.invoke(source, false, false)
                    return
                }
                if (activity.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) {
                    callback.invoke(source, true, false)
                    return
                }
                locationPrompt[0] = source to callback
                runCatching { locationPermission.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)) }
                    .onFailure { cancelLocationPrompt() }
            }
            override fun onGeolocationPermissionsHidePrompt() { cancelLocationPrompt() }
            override fun onShowFileChooser(v:WebView, callback:ValueCallback<Array<Uri>>, params:FileChooserParams):Boolean {
                pendingFile[0]?.onReceiveValue(null);pendingFile[0]=callback
                return try {pick.launch(params.createIntent());true} catch(_:Exception){pendingFile[0]=null;callback.onReceiveValue(null);true}
            }
        }
    }
    val supported=remember {
        val version = runCatching { WebView.getCurrentWebViewPackage()?.versionName?.substringBefore('.')?.toIntOrNull() }.getOrNull()
        val valid=(origin.scheme=="https" || (origin.scheme=="http" && origin.host in setOf("localhost","127.0.0.1","10.0.2.2"))) && origin.userInfo==null && origin.path.orEmpty().trim('/').isEmpty()
        valid && version != null && version >= 107
    }
    if (!supported) {
        Column(Modifier.safeDrawingPadding().padding(20.dp),verticalArrangement=Arrangement.spacedBy(12.dp)) {
            BudgetBrand()
            Text("Open Budget HQ Pro in your browser or enable an up-to-date Android System WebView to use it here.")
            Button(onClick={ external(activity, origin.buildUpon().path("/physical-assets").build()) }) { Text("Open inventory in browser") }
            OutlinedButton(onClick={ external(activity, origin.buildUpon().path("/stocks-crypto/").build()) }) { Text("Open Stocks & Crypto in browser") }
            TextButton(onClick={ external(activity, origin.buildUpon().path("/more").build()) }) { Text("Open all website tools") }
            TextButton(onClick=onTools) { Text("Device tools & offline dashboard") }
            AppearanceButton(onAppearance)
        }
        return
    }
    receiptPdf?.let { path -> ReceiptPdf(path, store, owner) { receiptPdf = null } }
    val content=remember(origin) { PackagedSuite(activity,origin) }
    DisposableEffect(Unit) { onDispose { cancelLocationPrompt();pendingFile[0]?.onReceiveValue(null);pendingFile[0]=null;hostPort[0]?.close() } }
    BackHandler(enabled=market!=null || canBack) {
        if(market!=null) { if(marketBack)charts[0]?.goBack() else market=null }
        else suite[0]?.goBack()
    }
    Column(Modifier.fillMaxSize().safeDrawingPadding()) {
        if(issue.isNotEmpty()) {
            Text(issue,Modifier.padding(12.dp))
            Row { TextButton(onClick={issue="";refresh++}){Text("Retry")} ;TextButton(onClick=onTools){Text("Device tools")} }
        }
        Box(Modifier.fillMaxSize()) {
            key(refresh) {
                AndroidView(factory={ctx->WebView(ctx).apply {
                    suite[0]=this;configure(this)
                    webViewClient=object:WebViewClient() {
                        override fun shouldInterceptRequest(v:WebView,r:WebResourceRequest)=content.intercept(r)
                        override fun shouldOverrideUrlLoading(v:WebView,r:WebResourceRequest):Boolean {
                            if(!r.isForMainFrame)return false
                            if(!r.url.sameOrigin(origin)){external(activity,r.url);return true}
                            if(r.url.isMarket()){market=r.url.toString();return true}
                            return r.url.path.orEmpty().startsWith("/api/")
                        }
                        override fun onPageStarted(v:WebView,url:String,icon:Bitmap?) {cancelLocationPrompt();hostPort[0]?.close();hostPort[0]=null}
                        override fun doUpdateVisitedHistory(v:WebView,url:String,reload:Boolean){canBack=v.canGoBack();val u=Uri.parse(url);if(u.sameOrigin(origin))savedPath=u.encodedPath.orEmpty()+(u.encodedQuery?.let{"?$it"}?:"")+(u.encodedFragment?.let{"#$it"}?:"")}
                        override fun onPageFinished(v:WebView,url:String) {
                            val u=Uri.parse(url)
                            if(!u.sameOrigin(origin) || u.isMarket() || u.path.orEmpty().startsWith("/api/") || store.userId!=owner || hostPort[0]!=null)return
                            val ports=v.createWebMessageChannel();hostPort[0]=ports[0]
                            ports[0].setWebMessageCallback(object:WebMessagePort.WebMessageCallback(){
                                override fun onMessage(port:WebMessagePort,event:WebMessage) {
                                    if(port!==hostPort[0] || store.userId!=owner)return
                                    val data=runCatching{JSONObject(event.data.orEmpty())}.getOrNull()?:return
                                    when(data.optString("action")){
                                        "signOut"->{
                                            activity.stopService(Intent(activity, MileageService::class.java))
                                            CookieManager.getInstance().removeAllCookies(null);signedOut()
                                        }
                                        "household"->data.optString("id").takeIf{it.isNotBlank() && it!=store.householdId}?.let {
                                            activity.stopService(Intent(activity, MileageService::class.java))
                                            chooseHouse(it)
                                        }
                                        "deviceTools"->showTools()
                                        "markets"->{val dest=Uri.parse(origin.toString()+data.optString("path"));if(dest.sameOrigin(origin)&&dest.isMarket())market=dest.toString()}
                                        "receiptPdf" -> {
                                            val path = data.optString("path")
                                            if (Regex("/api/households/[A-Za-z0-9-]+/attachments/[A-Za-z0-9-]+/file").matches(path)) receiptPdf = path
                                        }
                                        "print"->{val printer=activity.getSystemService(Context.PRINT_SERVICE) as android.print.PrintManager;printer.print("Budget HQ Pro",v.createPrintDocumentAdapter("Budget HQ Pro"),null)}
                                        "download","saveText"->export(data)
                                        "appearance" -> changeAppearance(data.optString("mode"))
                                        "mileageStatus" -> reportMileage()
                                        "mileageStart" -> if (v.isMileagePage(origin) && data.optBoolean("consent")) {
                                            if (activity.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) {
                                                startBackgroundMileage()
                                            } else backgroundMileagePermission.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION))
                                        }
                                        "mileageStop" -> if (v.isMileagePage(origin)) {
                                            activity.stopService(Intent(activity, MileageService::class.java))
                                        }
                                        "mileageDiscard" -> if (v.isMileagePage(origin)) {
                                            val household = store.householdId
                                            val draftId = data.optString("id")
                                            if (household != null && Regex("[a-f0-9-]{36}").matches(draftId)) {
                                                val drafts = store.mileageDrafts(owner, household)
                                                val retained = JSONArray()
                                                for (i in 0 until drafts.length()) if (drafts.getJSONObject(i).optString("id") != draftId) retained.put(drafts.getJSONObject(i))
                                                store.saveMileageDrafts(owner, household, retained)
                                                reportMileage()
                                            }
                                        }
                                    }
                                }
                            })
                            val active=store.token?:return
                            val session=JSONObject().put("kind","budget-device-session").put("token",active).put("user",owner).put("household",store.householdId)
                                .put("appearance", currentAppearance).put("backgroundMileage", true)
                            v.postWebMessage(WebMessage(session.toString(),arrayOf(ports[1])),origin)
                        }
                        override fun onReceivedError(v:WebView,r:WebResourceRequest,e:WebResourceError) { if(r.isForMainFrame)issue="The mobile workspace could not open." }
                    }
                    loadUrl(origin.toString()+savedPath)
                }},modifier=Modifier.fillMaxSize(),update={ it.setBackgroundColor(background) },onRelease={v->hostPort[0]?.close();hostPort[0]=null;suite[0]=null;v.stopLoading();v.destroy()})
            }
            market?.let { address->
                var marketLocation by rememberSaveable(address) { mutableStateOf(address) }
                Surface(Modifier.fillMaxSize()) { Column {
                    Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.SpaceBetween) {
                        TextButton(onClick={market=null}){Text("‹  Budget HQ Pro")}
                        TextButton(onClick={charts[0]?.reload()}){Text("Refresh markets")}
                    }
                    key(dark) {
                        AndroidView(factory={ ctx ->
                            val config = Configuration(ctx.resources.configuration)
                            val nightMode = if (dark) Configuration.UI_MODE_NIGHT_YES else Configuration.UI_MODE_NIGHT_NO
                            config.uiMode = (config.uiMode and Configuration.UI_MODE_NIGHT_MASK.inv()) or nightMode
                            val style = if (dark) android.R.style.Theme_Material_NoActionBar else android.R.style.Theme_Material_Light_NoActionBar
                            val themedContext = ContextThemeWrapper(ctx, style).apply { applyOverrideConfiguration(config) }
                            WebView(themedContext).apply {
                                charts[0]=this;marketBack=false;configure(this)
                                if (Build.VERSION.SDK_INT >= 33) settings.setAlgorithmicDarkeningAllowed(dark)
                                // Market Pulse authenticates with the site's HttpOnly market cookie and receives no device message port.
                                webViewClient=object:WebViewClient(){
                                    override fun shouldOverrideUrlLoading(v:WebView,r:WebResourceRequest):Boolean {
                                        if(!r.isForMainFrame)return false
                                        if(!r.url.sameOrigin(origin)){external(activity,r.url);return true}
                                        if(r.url.isMarket())return false
                                        market=null
                                        if(r.url.path=="/login")message("Markets could not connect to your account. Open Markets to retry.")
                                        else if(!r.url.path.orEmpty().startsWith("/api/"))suite[0]?.loadUrl(r.url.toString())
                                        return true
                                    }
                                    override fun doUpdateVisitedHistory(v:WebView,url:String,reload:Boolean) {
                                        marketBack = v.canGoBack()
                                        val visited = Uri.parse(url)
                                        if (visited.sameOrigin(origin) && visited.isMarket()) marketLocation = url
                                    }
                                }
                                loadUrl(marketLocation)
                            }
                        },modifier=Modifier.fillMaxSize(),update={ it.setBackgroundColor(background) },onRelease={v->charts[0]=null;v.stopLoading();v.destroy()})
                    }
                }}
            }
        }
    }
}
