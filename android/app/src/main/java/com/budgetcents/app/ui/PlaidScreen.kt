package com.budgetcents.app.ui

import android.content.Intent
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import com.budgetcents.app.BudgetApi
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.math.BigDecimal
import java.util.Currency

private fun JSONObject.entries(key: String): List<JSONObject> {
    val rows = optJSONArray(key) ?: return emptyList()
    return (0 until rows.length()).mapNotNull(rows::optJSONObject)
}

private fun JSONObject.text(key: String): String = if (isNull(key)) "" else optString(key)

private fun JSONObject.plaidAmount(key: String): String {
    if (isNull(key)) return ""
    val scale = runCatching { Currency.getInstance(text("currency")).defaultFractionDigits }.getOrDefault(-1)
    return if (scale < 0) "" else BigDecimal.valueOf(getLong(key), scale).toPlainString()
}

private fun plaidCell(value: String): String {
    val safe = if (value.firstOrNull() in listOf('=', '+', '-', '@', '\t', '\r')) "'$value" else value
    return "\"" + safe.replace("\"", "\"\"") + "\""
}

@Composable
internal fun PlaidScreen(api: BudgetApi, hid: String, privacy: Boolean, role: String) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val path = "/api/households/$hid/providers/plaid"
    var state by remember(hid) { mutableStateOf<JSONObject?>(null) }
    var product by remember(hid) { mutableStateOf("transactions") }
    var ticket by remember(hid) { mutableStateOf("") }
    var link by remember(hid) { mutableStateOf("") }
    var consent by remember(hid) { mutableStateOf(false) }
    var busy by remember(hid) { mutableStateOf(false) }
    var message by remember(hid) { mutableStateOf("") }
    var selected by remember(hid) { mutableStateOf("") }
    var account by remember(hid) { mutableStateOf("") }
    var snapshot by remember(hid) { mutableStateOf<JSONObject?>(null) }
    var pendingCsv by remember(hid) { mutableStateOf("") }
    var disconnect by remember(hid) { mutableStateOf("") }
    suspend fun request(method: String, suffix: String = "", body: JSONObject? = null) =
        withContext(Dispatchers.IO) { api.request(method, "$path$suffix", body) }
    fun act(work: suspend () -> Unit) {
        if (busy) return
        busy = true
        message = ""
        scope.launch {
            try { work() }
            catch (error: CancellationException) { throw error }
            catch (error: Exception) { message = error.message ?: "Could not complete the Plaid request." }
            finally { busy = false }
        }
    }
    val save = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("text/csv")) { uri ->
        val contents = pendingCsv
        pendingCsv = ""
        if (uri != null && contents.isNotEmpty() && !privacy) act {
            withContext(Dispatchers.IO) {
                context.contentResolver.openOutputStream(uri, "wt")?.bufferedWriter()?.use { it.write(contents) }
                    ?: error("Could not save bank history.")
            }
            message = "Bank history saved for import."
        }
    }
    LaunchedEffect(hid) { act { state = request("GET") } }
    LaunchedEffect(privacy) { if (privacy) { snapshot = null; pendingCsv = "" } }
    Text("Plaid bank and credit connections", style = MaterialTheme.typography.titleLarge)
    if (message.isNotEmpty()) Text(message)
    if (state == null && !busy) TextButton(onClick = { act { state = request("GET") } }) { Text("Reload Plaid connections") }
    if (privacy) {
        Text("Plaid details are hidden in privacy mode.")
        return
    }
    if (state?.optBoolean("configured") == false) Text("Plaid requires server configuration.")
    if (state?.text("env") == "sandbox") Text("Plaid sandbox for test institutions.")
    if (state?.optBoolean("configured") == true && role in setOf("owner", "admin", "editor", "contributor")) {
        val products = listOf("transactions" to "Bank transactions", "liabilities" to "Credit and loan statements",
            "investments" to "Brokerage holdings and activity")
        products.forEach { (id, label) ->
            FilterChip(selected = product == id, onClick = { product = id; consent = false }, label = { Text(label) }, enabled = !busy)
        }
        FilterChip(selected = consent, onClick = { consent = !consent },
            label = { Text("Allow Plaid to read selected data") }, enabled = !busy)
        Button(enabled = !busy && consent, onClick = { act {
            val started = request("POST", "/start", JSONObject().put("product", product).put("consent", true))
            val url = Uri.parse(started.getString("hostedUrl"))
            require(url.scheme == "https" && url.host == "secure.plaid.com") { "The authorization address is invalid." }
            ticket = started.getString("ticket")
            link = url.toString()
        } }) { Text("Create authorization link") }
        if (link.isNotEmpty()) TextButton(enabled = !busy, onClick = { act {
            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link)))
        } }) { Text("Authorize institution in browser") }
        if (ticket.isNotEmpty()) Button(enabled = !busy, onClick = { act {
            request("POST", "/finish", JSONObject().put("ticket", ticket))
            ticket = ""; link = ""; consent = false
            state = request("GET"); message = "Plaid connection saved."
        } }) { Text("Finish after authorizing") }
    }
    state?.entries("connections").orEmpty().forEach { connection ->
        val id = connection.getString("id")
        Text(connection.text("institution"), style = MaterialTheme.typography.titleMedium)
        Button(enabled = !busy, onClick = { act {
            val refreshed = request("POST", "/$id/refresh", JSONObject())
            selected = id; account = ""; snapshot = refreshed
        } }) {
            Text(when (connection.text("product")) {
                "liabilities" -> "Refresh credit and loan statements"
                "investments" -> "Preview brokerage activity"
                else -> "Preview posted bank history"
            })
        }
        TextButton(enabled = !busy, onClick = { disconnect = id }) { Text("Disconnect from Plaid") }
    }
    if (disconnect.isNotEmpty()) AlertDialog(
        onDismissRequest = { if (!busy) disconnect = "" },
        title = { Text("Disconnect from Plaid?") },
        text = { Text("This removes the institution authorization for this connection.") },
        confirmButton = { TextButton(enabled = !busy, onClick = { act {
            request("DELETE", "/$disconnect")
            if (selected == disconnect) { snapshot = null; selected = ""; account = "" }
            disconnect = ""; state = request("GET")
        } }) { Text("Disconnect") } },
        dismissButton = { TextButton(enabled = !busy, onClick = { disconnect = "" }) { Text("Keep connected") } }
    )
    snapshot?.let { data ->
        Text("Retrieved from Plaid ${data.text("observedAt")}")
        if (data.has("liabilities")) {
            val debts = data.entries("liabilities")
            if (debts.isEmpty()) Text("No statement data was returned.")
            debts.forEach { debt ->
                Text(debt.text("name"), style = MaterialTheme.typography.titleMedium)
                val code = debt.text("currency")
                listOf("Statement balance" to "statementMinor", "Minimum payment" to "minimumMinor",
                    "Next scheduled payment" to "scheduledMinor").forEach { (label, field) ->
                    val amount = debt.plaidAmount(field)
                    Text("$label: ${if (amount.isEmpty()) "Unavailable" else "$code $amount"}")
                }
                Text("Statement date: ${debt.text("statementDate").ifEmpty { "Unavailable" }}")
                Text("Due: ${debt.text("dueDate").ifEmpty { "Unavailable" }}")
            }
        } else {
            Text("${data.text("start")} through ${data.text("end")}")
            data.entries("accounts").forEach { source ->
                TextButton(enabled = !busy, onClick = { account = source.getString("id") }) {
                    val mask = source.text("mask")
                    val name = source.text("name") + if (mask.isEmpty()) "" else " (ending $mask)"
                    Text(if (account == source.getString("id")) "$name selected" else name)
                }
            }
            if (account.isNotEmpty()) {
                val transactions = data.entries("transactions").filter { it.text("accountId") == account }
                val positions = data.entries("positions").filter { it.text("accountId") == account }
                val trades = data.entries("trades").filter { it.text("accountId") == account }
                transactions.forEach { row ->
                    Text("${row.text("date")} · ${row.text("payee")} · ${row.text("currency")} ${row.plaidAmount("amountMinor")}")
                }
                positions.forEach { Text("${it.text("symbol").ifEmpty { it.text("name") }} · ${it.text("quantity")} units") }
                trades.forEach { Text("${it.text("date")} · ${it.text("symbol")} · ${it.text("subtype")}") }
                if (transactions.isNotEmpty()) Button(enabled = !busy, onClick = {
                    pendingCsv = buildString {
                        appendLine("Date,Payee,Debit,Credit,Currency,Transaction ID")
                        transactions.forEach { row ->
                            val amount = row.plaidAmount("amountMinor")
                            val debit = if (amount.startsWith("-")) amount.drop(1) else ""
                            val credit = if (debit.isEmpty()) amount else ""
                            appendLine(listOf(row.text("date"), row.text("payee"), debit, credit, row.text("currency"), row.text("id"))
                                .joinToString(",") { plaidCell(it) })
                        }
                    }
                    save.launch("plaid-posted-transactions.csv")
                }) { Text("Save bank CSV") }
            }
            if (!data.isNull("nextOffset")) TextButton(enabled = !busy, onClick = { act {
                val next = JSONObject().put("start", data.getString("start")).put("end", data.getString("end"))
                    .put("offset", data.getInt("nextOffset"))
                snapshot = request("POST", "/$selected/refresh", next)
            } }) { Text("Next history page") }
        }
    }
}
