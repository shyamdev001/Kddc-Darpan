package `in`.kdcc.darpan

import android.app.Activity
import android.app.ActivityManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.provider.Settings
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.os.SystemClock
import android.util.DisplayMetrics
import android.util.Log
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.TextView
import android.widget.Toast
import androidx.media3.ui.PlayerView
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone

/**
 * The only screen. States: setup (server address) -> pairing (shows code) -> live (plays content).
 * Once paired, the TV plays its last saved manifest straight away, even with no network.
 */
class MainActivity : Activity(), DeviceLink.Listener {
    private val scope = MainScope()
    private val syncLock = Mutex()

    /** The server's public keys built into this APK (SEC1); empty in a build made before keys were set. */
    private val manifestKeys by lazy { ManifestSignature.parseKeys(BuildConfig.MANIFEST_KEYS) }

    /** Why the last manifest was refused, reported in the heartbeat until a good one arrives. */
    @Volatile private var manifestRefused: String? = null

    private lateinit var prefs: Prefs
    private lateinit var api: Api
    private lateinit var cache: MediaCache
    /** The manifest on screen (every file verified). */
    private lateinit var store: ManifestStore

    /** A newer manifest whose files are still downloading (docs/AUDIT.md, OF1). */
    private lateinit var stagedStore: ManifestStore
    private lateinit var plays: PlayLogStore
    private lateinit var updater: Updater
    private lateinit var playback: Playback
    private lateinit var broadcasts: BroadcastPlayer
    private lateinit var downloader: Downloader

    private lateinit var root: FrameLayout
    private lateinit var stage: FrameLayout
    private lateinit var idlePanel: View
    private lateinit var idleDetail: TextView
    private lateinit var pairPanel: View
    private lateinit var pairCode: TextView
    private lateinit var pairStatus: TextView
    private lateinit var setupPanel: View
    private lateinit var serverInput: EditText
    private lateinit var connectButton: Button
    private lateinit var setupMessage: TextView
    private lateinit var repairBadge: TextView

    private var flow: Job? = null
    private var periodic: Job? = null
    private var playUploads: Job? = null
    private var repair: Job? = null
    private var link: DeviceLink? = null
    private var network: NetworkWatch? = null
    private var networkBack: Job? = null
    /** The newest manifest received (on screen or still downloading); sent in the heartbeat. */
    private var manifestVersion: String? = null

    /** On screen: every file verified, or the first manifest this TV ever had. */
    @Volatile private var active: Manifest? = null

    /** Received, waiting for its files; goes on screen in one step when they are all here. */
    @Volatile private var staged: Manifest? = null
    private var stagedRaw: String? = null
    private var stagedAt = 0L
    private var brightness: Int? = null // percent from the display hours; null = the TV's own
    /** Outside display hours: "black" (lit, lowest backlight) or "panelOff"; null in hours. */
    private var nightMode: String? = null
    private val menuPresses = KioskPin.Presses()
    private var pinDialog: android.app.AlertDialog? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        setContentView(R.layout.activity_main)

        root = findViewById(R.id.root)
        stage = findViewById(R.id.stage)
        idlePanel = findViewById(R.id.idlePanel)
        idleDetail = findViewById(R.id.idleDetail)
        pairPanel = findViewById(R.id.pairPanel)
        pairCode = findViewById(R.id.pairCode)
        pairStatus = findViewById(R.id.pairStatus)
        setupPanel = findViewById(R.id.setupPanel)
        serverInput = findViewById(R.id.serverInput)
        connectButton = findViewById(R.id.connectButton)
        setupMessage = findViewById(R.id.setupMessage)
        repairBadge = findViewById(R.id.repairBadge)

        prefs = Prefs(this)
        api = Api(prefs)
        cache = MediaCache(filesDir, api.http, prefs)
        // A saved copy only counts if it parses; otherwise the previous good one is used.
        store = ManifestStore(filesDir) { raw -> runCatching { api.parseManifest(raw) }.isSuccess }
        stagedStore = ManifestStore(filesDir, "manifest.staged.json") { raw -> runCatching { api.parseManifest(raw) }.isSuccess }
        plays = PlayLogStore(filesDir, bootId())
        updater = Updater(
            this,
            api.http,
            prefs,
            quietNow = {
                val m = active
                InstallTime.quiet(m?.settings?.hours, TrustedClock.now(), TrustedClock.certain, m != null && broadcasts.isLive(m.broadcast))
            },
        ) { runOnUiThread { link?.sendHeartbeat() } }
        playback = Playback(
            this,
            findViewById<ImageView>(R.id.imageA),
            findViewById<ImageView>(R.id.imageB),
            findViewById<PlayerView>(R.id.video),
            cache,
            plays,
            scope,
            onState = { state -> onPlayState(state) },
            onIdleReason = { reason -> idleDetail.text = reason },
            onNowPlaying = { link?.sendHeartbeat() },
        )
        broadcasts = BroadcastPlayer(
            this,
            stage,
            cache,
            prefs,
            scope,
            onEnded = { playback.hold(false) },
            onStatus = { link?.sendHeartbeat() },
        )

        downloader = Downloader(
            scope,
            Dispatchers.IO,
            has = { cache.has(it) },
            fetch = { cache.download(it) },
            cleanup = { cache.cleanup(it) },
            onDone = { m, complete -> scope.launch { filesDone(m, complete) } },
            onAuthLost = { runOnUiThread { onUnauthorized() } },
            // Never delete what is on screen while a newer manifest downloads (OF2).
            keepAlso = { ManifestSwitch.keep(active, staged) },
            freeBytes = { cache.dir.usableSpace },
        )

        findViewById<Button>(R.id.changeServer).apply {
            setOnClickListener { showSetup(null) }
            // Branch TVs (release) do not offer it on screen (SEC2); an installer uses the Menu key.
            // A server it is pointed at still cannot sign manifests, so it cannot put content on screen.
            if (!BuildConfig.DEBUG) visibility = View.GONE
        }
        connectButton.setOnClickListener { saveServer() }
        serverInput.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE) {
                saveServer()
                true
            } else {
                false
            }
        }

        // Right after a crash the app waits before running again (K2), however it was reopened:
        // Android reopening its home app or the watchdog must not restart a crash loop at once.
        val wait = crashes.coolDownMs(SystemClock.elapsedRealtime())
        if (wait > 0) {
            idlePanel.visibility = View.VISIBLE
            idleDetail.text = getString(R.string.restart_wait, ((wait + 999) / 1000).toInt())
            flow = scope.launch {
                delay(wait)
                idlePanel.visibility = View.GONE
                if (prefs.serverUrl.isBlank()) showSetup(null) else begin()
            }
        } else if (prefs.serverUrl.isBlank()) {
            showSetup(null)
        } else {
            begin()
        }
        scope.launch { kioskLoop() }
        wakeFromIntent(intent)
        // A screen-off test that a restart cut short: its result is still learned (TV control A).
        if (PowerControl.testOpen(this)) scope.launch { finishScreenOffTest() }
        registerReceiver(screenPower, IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_SCREEN_ON)
        })
    }

    /** The panel going dark or coming back; only a running app hears these (DC9). */
    private val screenPower = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.action) {
                Intent.ACTION_SCREEN_OFF -> if (offWatch.away(OffWatch.Kind.SCREEN, Kiosk.inMaintenance(context))) {
                    Log.w(TAG, "The TV turned the screen off during display hours")
                    link?.sendHeartbeat()
                }
                Intent.ACTION_SCREEN_ON -> {
                    if (visible && offWatch.back()) link?.sendHeartbeat()
                    // Back from the power key or the night: kiosk, backlight and content as they should be.
                    if (offWatch.inHours == true) {
                        Kiosk.enforce(this@MainActivity)
                        applyBrightness()
                        scope.launch { sync() }
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        wakeFromIntent(intent)
    }

    /** Opened by a wake alarm: allowed to switch the panel on for a few seconds (not for good, so
     *  the watchdog never lights a TV that is off on purpose). */
    private fun wakeFromIntent(i: Intent?) {
        if (i == null || !i.getBooleanExtra(EXTRA_WAKE, false)) return
        i.removeExtra(EXTRA_WAKE)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setTurnScreenOn(true)
            root.postDelayed({ setTurnScreenOn(false) }, 10_000)
        }
        PowerControl.wake(this)
    }

    /** The day value in hours; the lowest backlight on a lit night. */
    private fun applyBrightness() {
        if (nightMode == "black") Brightness.night(this) else Brightness.apply(this, brightness)
    }

    override fun onStart() {
        super.onStart()
        visible = true
        if (offWatch.back()) link?.sendHeartbeat()
    }

    override fun onResume() {
        super.onResume()
        Kiosk.enforce(this)
        applyBrightness() // again, in case it was changed during maintenance
    }

    override fun onStop() {
        visible = false
        // Still lit but the app is gone: another input or app took the screen (the TV's power-on
        // input, a remote's input key). A dark screen is the receiver's to count (DC9).
        val lit = (getSystemService(Context.POWER_SERVICE) as PowerManager).isInteractive
        if (lit && !isFinishing && offWatch.away(OffWatch.Kind.INPUT, Kiosk.inMaintenance(this))) {
            Log.w(TAG, "Another input or app took the screen during display hours")
            link?.sendHeartbeat()
        }
        super.onStop()
    }

    /** Ends maintenance on time and keeps the app pinned; tells the dashboard when the state changes. */
    private suspend fun kioskLoop() {
        var last = Kiosk.state(this)
        while (scope.isActive) {
            delay(30_000)
            if (Kiosk.holds(this)) {
                if (visible) Kiosk.enforce(this) else Kiosk.bringToFront(this)
            } else if (Kiosk.isOwner(this) && visible) {
                Kiosk.enforce(this) // maintenance or exited: keeps the TV unlocked as it should be
            }
            val now = Kiosk.state(this)
            if (now != last) {
                last = now
                link?.sendHeartbeat()
            }
        }
    }

    /**
     * Menu on a locked kiosk TV (K1). With a PIN from head office: Menu five times within three
     * seconds asks for it, online or offline. Without one: the older rule, Menu unlocks while the TV
     * cannot reach the server (a changed Wi-Fi password must be fixable at the branch), so a TV is
     * never left with no local way in. Either way the unlock lasts 15 minutes and is logged.
     */
    private fun lockedMenu() {
        val sequence = menuPresses.press(SystemClock.elapsedRealtime())
        val pin = prefs.kioskPin
        if (pin == null) {
            if (link?.connected != true) {
                unlockHere("offlineUnlock", getString(R.string.kiosk_offline_unlock))
            } else if (menuPresses.count <= 1) {
                Toast.makeText(this, getString(R.string.kiosk_locked), Toast.LENGTH_LONG).show()
            }
            return
        }
        if (sequence) askPin(pin) else if (menuPresses.count == 1) Toast.makeText(this, getString(R.string.kiosk_locked_pin), Toast.LENGTH_LONG).show()
    }

    private fun askPin(pin: KioskPinHash) {
        if (pinDialog?.isShowing == true) return
        val blocked = KioskPin.blockedFor(KioskPin.gate(this), System.currentTimeMillis())
        if (blocked > 0) {
            Toast.makeText(this, getString(R.string.kiosk_pin_blocked, ((blocked + 59_999) / 60_000).toInt()), Toast.LENGTH_LONG).show()
            return
        }
        val input = EditText(this).apply {
            inputType = android.text.InputType.TYPE_CLASS_NUMBER or android.text.InputType.TYPE_NUMBER_VARIATION_PASSWORD
            filters = arrayOf<android.text.InputFilter>(android.text.InputFilter.LengthFilter(12))
        }
        pinDialog = android.app.AlertDialog.Builder(this)
            .setTitle(R.string.kiosk_pin_title)
            .setMessage(R.string.kiosk_pin_hint)
            .setView(input)
            .setPositiveButton(R.string.kiosk_pin_unlock) { _, _ -> checkPin(input.text.toString(), pin) }
            .setNegativeButton(R.string.kiosk_pin_cancel, null)
            .create()
            .also {
                it.window?.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE)
                it.show()
                input.requestFocus()
            }
    }

    private fun checkPin(entered: String, pin: KioskPinHash) {
        scope.launch {
            val ok = withContext(Dispatchers.Default) { runCatching { KioskPin.matches(entered.trim(), pin) }.getOrDefault(false) }
            val now = System.currentTimeMillis()
            if (ok) {
                KioskPin.saveGate(this@MainActivity, KioskPin.Gate())
                unlockHere("pinUnlock", getString(R.string.kiosk_pin_ok))
                return@launch
            }
            val (gate, blockedNow) = KioskPin.wrong(KioskPin.gate(this@MainActivity), now)
            KioskPin.saveGate(this@MainActivity, gate)
            KioskPin.record(this@MainActivity, if (blockedNow) "pinBlocked" else "pinFailed", now)
            link?.sendHeartbeat()
            val text = if (blockedNow) getString(R.string.kiosk_pin_blocked, (KioskPin.BLOCK_MS / 60_000).toInt()) else getString(R.string.kiosk_pin_wrong)
            Toast.makeText(this@MainActivity, text, Toast.LENGTH_LONG).show()
        }
    }

    /** Opens maintenance from the TV itself, records it for the activity log, and opens settings. */
    private fun unlockHere(kind: String, message: String) {
        Kiosk.startMaintenance(this)
        KioskPin.record(this, kind)
        link?.sendHeartbeat()
        Toast.makeText(this, message, Toast.LENGTH_LONG).show()
        openTvSettings()
    }

    /** The TV's own settings (Wi-Fi, display). In kiosk mode only once unlocked (see [lockedMenu]). */
    private fun openTvSettings() {
        if (Kiosk.holds(this)) return lockedMenu()
        try {
            startActivity(Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: Exception) {
            Log.w(TAG, "No settings screen on this TV", e)
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) hideSystemUi()
    }

    @Deprecated("Back is ignored while playing so a stray remote press does not exit the signage.")
    override fun onBackPressed() {
        if (setupPanel.visibility == View.VISIBLE && prefs.serverUrl.isNotBlank()) {
            setupPanel.visibility = View.GONE
            begin()
        }
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (keyCode == KeyEvent.KEYCODE_MENU || keyCode == KeyEvent.KEYCODE_SETTINGS) {
            if (pairPanel.visibility == View.VISIBLE) {
                // Before pairing: server setup.
                showSetup(null)
            } else {
                // On the server screen or while live: the TV's own settings (Wi-Fi, display),
                // or on a locked kiosk TV the PIN (K1).
                if (Kiosk.holds(this)) lockedMenu() else openTvSettings()
            }
            return true
        }
        return super.onKeyDown(keyCode, event)
    }

    override fun onDestroy() {
        try {
            unregisterReceiver(screenPower)
        } catch (e: IllegalArgumentException) {
            // never registered
        }
        pinDialog?.dismiss()
        stopLive()
        broadcasts.stop()
        playback.release()
        scope.cancel()
        super.onDestroy()
    }

    // ---------- Flow ----------

    private fun begin() {
        flow?.cancel()
        flow = scope.launch {
            if (prefs.deviceToken != null && prefs.paired) {
                // Offline first: put the last known content on screen before touching the network.
                store.load()?.let { raw ->
                    try {
                        val m = api.parseManifest(raw)
                        active = m
                        manifestVersion = m.version
                        show(m)
                    } catch (e: Exception) {
                        Log.w(TAG, "Saved manifest unreadable", e)
                    }
                }
                // One that was still downloading when the TV went off: carry on with it.
                stagedStore.load()?.let { raw ->
                    try {
                        syncLock.withLock { offer(raw, api.parseManifest(raw)) }
                    } catch (e: Exception) {
                        Log.w(TAG, "Saved staged manifest unreadable", e)
                    }
                }
                goLive()
            } else {
                pair()
            }
        }
    }

    private suspend fun pair() {
        stopLive()
        broadcasts.stop()
        playback.stop()
        showPairing(null, getString(R.string.pair_waiting))
        val backoff = Backoff(5_000, 60_000)
        while (scope.isActive) {
            try {
                if (prefs.deviceToken == null) {
                    val r = api.register(registerRequest())
                    prefs.saveDevice(r.deviceId, r.deviceToken)
                    showPairing(r.pairingCode, null)
                }
                val s = api.status()
                if (s.paired) {
                    prefs.paired = true
                    goLive()
                    return
                }
                showPairing(s.pairingCode, null)
                backoff.reset()
                delay(5_000)
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (e.code == 401) {
                    prefs.clearDevice() // token unknown to the server: register again
                    continue
                }
                showPairing(null, "The server replied with an error (${e.code}). Retrying…")
                delay(backoff.next())
            } catch (e: Exception) {
                showPairing(null, "Cannot reach ${prefs.serverUrl}. Retrying…")
                delay(backoff.next())
            }
        }
    }

    private fun goLive() {
        pairPanel.visibility = View.GONE
        setupPanel.visibility = View.GONE
        stopLive()
        val token = prefs.deviceToken ?: return begin()
        link = DeviceLink(prefs.serverUrl, token, this).also { it.connect() }
        network = NetworkWatch(this) { runOnUiThread { onNetworkBack() } }.also { it.start() }
        // The socket pushes changes; this is the safety net if a push is missed.
        periodic = scope.launch {
            while (isActive) {
                sync()
                delay(SYNC_EVERY_MS)
            }
        }
        playUploads = scope.launch {
            delay(PLAYLOG_FIRST_MS)
            while (isActive) {
                uploadPlays()
                delay(PLAYLOG_EVERY_MS)
            }
        }
    }

    /** Sends saved play logs in batches; whatever fails stays saved for the next hour. */
    private suspend fun uploadPlays() {
        try {
            while (true) {
                val lines = withContext(Dispatchers.IO) { plays.pending(PLAYLOG_BATCH) }
                if (lines.isEmpty()) return
                // A line cut short by a power cut would spoil the batch; skip it.
                val good = lines.filter { runCatching { JSONObject(it) }.isSuccess }
                if (good.isNotEmpty()) {
                    try {
                        api.uploadPlayLogs("{\"entries\":[" + good.joinToString(",") + "]}")
                    } catch (e: ApiException) {
                        if (e.code != 400) throw e
                        Log.w(TAG, "Server refused a play log batch; dropping it: ${e.message}")
                    }
                }
                withContext(Dispatchers.IO) { plays.drop(lines.size) }
                if (lines.size < PLAYLOG_BATCH) return
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            Log.w(TAG, "Play log upload failed; will retry", e)
        }
    }

    private fun registerRequest() = RegisterRequest(
        hardwareId = prefs.hardwareId(),
        model = "${Build.MANUFACTURER} ${Build.MODEL}".take(120),
        osVersion = "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})".take(60),
        resolution = resolution(),
        appVersion = BuildConfig.VERSION_NAME,
    )

    /**
     * Cable or WiFi back (OF7): reconnect and sync now, after a random 0-10 s so a branch's TVs, or
     * the whole bank after an outage, do not all call the server in the same second.
     */
    private fun onNetworkBack() {
        if (networkBack?.isActive == true) return
        networkBack = scope.launch {
            delay(kotlin.random.Random.nextLong(10_000))
            link?.networkBack()
            sync() // also restarts any download that failed while the network was down
        }
    }

    private fun stopLive() {
        network?.stop()
        network = null
        networkBack?.cancel()
        networkBack = null
        repair?.cancel()
        repair = null
        showRepairCode(null)
        link?.close()
        link = null
        periodic?.cancel()
        periodic = null
        playUploads?.cancel()
        playUploads = null
    }

    /**
     * Fetch the manifest and hand it to [offer]; missing files download in the background.
     * The lock covers only the quick part, so a broadcast pushed meanwhile is never kept waiting
     * behind a long download. True if the fetch worked.
     */
    private suspend fun sync(): Boolean = syncLock.withLock {
        try {
            val signed = api.manifestSigned()
            val required = !BuildConfig.DEBUG
            ManifestSignature.check(signed.body, signed.signature, manifestKeys, required)?.let { throw ManifestRefusedException(it) }
            val raw = signed.raw
            val m = api.parseManifest(raw)
            ManifestSignature.checkScreen(m.screenId, prefs.deviceId, manifestKeys.isNotEmpty(), required)
                ?.let { throw ManifestRefusedException(it) }
            manifestRefused = null
            offer(raw, m)
            link?.sendHeartbeat()
            // May wait minutes; must not hold the sync lock. In rescue mode without the usual spread:
            // a fixed version is how a crash-looping TV gets well again (K2, K3).
            scope.launch { updater.consider(m.app, urgent = crashes.inRescue()) }
            return@withLock true
        } catch (e: CancellationException) {
            throw e
        } catch (e: ManifestRefusedException) {
            // Not from our server, or altered on the way: keep the last good manifest playing (SEC1).
            Log.w(TAG, e.message ?: "Manifest refused")
            manifestRefused = e.message
            link?.sendHeartbeat()
        } catch (e: ApiException) {
            when (e.code) {
                401, 403 -> onUnauthorized() // keeps playing; see onUnauthorized
                else -> Log.w(TAG, "Sync failed (${e.code}); still playing the last content")
            }
        } catch (e: Exception) {
            Log.w(TAG, "Sync failed; still playing the last content", e)
        }
        false
    }

    /**
     * A manifest from the server, or the one saved while its files downloaded. It goes on screen in
     * one step once every file is here; until then the current one keeps playing, minus any ad head
     * office removed, with the new settings and any broadcast (see [ManifestSwitch]). Call with
     * [syncLock] held.
     */
    private suspend fun offer(raw: String, m: Manifest) {
        manifestVersion = m.version
        if (staged == null) stagedAt = SystemClock.elapsedRealtime()
        when (val d = ManifestSwitch.decide(active, m, { cache.has(it) }, SystemClock.elapsedRealtime() - stagedAt)) {
            ManifestSwitch.Decision.Switch -> promote(raw, m)
            is ManifestSwitch.Decision.Wait -> {
                if (raw != stagedRaw) {
                    staged = m
                    stagedRaw = raw
                    withContext(Dispatchers.IO) {
                        try {
                            stagedStore.save(raw)
                        } catch (e: IOException) {
                            Log.w(TAG, "Could not save the staged manifest", e) // e.g. disk full; fetched again later
                        }
                    }
                }
                show(d.play)
            }
        }
        // The whole manifest, also in safe mode: stripping is for the screen, not for the files (OF2).
        downloader.want(m)
    }

    /** [m] becomes the manifest on screen and the one the TV starts with. */
    private suspend fun promote(raw: String, m: Manifest) {
        active = m
        staged = null
        stagedRaw = null
        withContext(Dispatchers.IO) {
            try {
                store.save(raw)
            } catch (e: IOException) {
                Log.w(TAG, "Could not save the manifest; showing it anyway", e) // e.g. disk full
            }
            stagedStore.clear()
        }
        show(m)
    }

    /** A download pass ended. When every file of the waiting manifest is here, it goes on screen now. */
    private suspend fun filesDone(m: Manifest, complete: Boolean) {
        syncLock.withLock {
            val raw = stagedRaw
            if (complete && raw != null && staged?.version == m.version) promote(raw, m)
        }
        link?.sendHeartbeat()
    }

    private fun show(m: Manifest) = applyManifest(forThisTv(m))

    private val crashes: CrashLog get() = (application as DarpanApp).crashes

    /**
     * In safe mode (many crashes lately) only posters play; in rescue mode (still crashing) only the
     * default slide. The saved manifest stays complete.
     */
    private fun forThisTv(m: Manifest): Manifest = when {
        crashes.inRescue() -> CrashLog.rescue(m)
        crashes.inSafeMode() -> CrashLog.strip(m)
        else -> m
    }

    private fun applyManifest(m: Manifest) {
        prefs.kioskPin = m.settings.kioskPin // kept, so the PIN works with no server (K1)
        // The server's clock, even from a saved manifest, beats a TV clock reset by a power cut.
        m.generatedAt?.let { parseIso(it) }?.let { TrustedClock.serverTime(it) }
        applyOrientation(m.settings.orientation == "PORTRAIT")
        brightness = m.settings.hours?.brightness
        applyBrightness()
        // A broadcast takes the screen before the playlists can start again.
        playback.hold(broadcasts.isLive(m.broadcast))
        playback.setManifest(m)
        broadcasts.show(m.broadcast)
    }

    /**
     * Outside display hours the screen goes dark (TV control A): black at the lowest backlight with
     * the panel kept awake, so it is surely back at the on time; or, on a device-owner TV that
     * passed "Test screen off", the panel off with an alarm that switches it on again. During hours
     * it is kept awake. The "nothing to play" panel shows only in hours.
     */
    private fun onPlayState(state: PlayState) {
        idlePanel.visibility = if (state == PlayState.NOTHING) View.VISIBLE else View.GONE
        offWatch.inHours = when (state) {
            PlayState.OFF_HOURS -> false
            PlayState.STOPPED -> null
            else -> true
        }
        if (state == PlayState.OFF_HOURS) enterNight() else leaveNight()
    }

    private fun enterNight() {
        if (nightMode != null) return
        val wakeAt = PowerControl.nextOnAt(active?.settings?.hours, TrustedClock.now())
        val panelOff = PowerControl.panelOffAtNight(Kiosk.isOwner(this), Capabilities.learned(this, Capabilities.KEY_SCREEN_OFF))
        if (panelOff && wakeAt != null && TrustedClock.certain && !PowerControl.testOpen(this)) {
            PowerControl.scheduleNightWake(this, wakeAt)
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            if (PowerControl.panelOff(this)) {
                nightMode = "panelOff"
                link?.sendHeartbeat()
                return
            }
            PowerControl.scheduleNightWake(this, null)
        }
        nightMode = "black"
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        Brightness.night(this)
        link?.sendHeartbeat()
    }

    private fun leaveNight() {
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (nightMode == null) return
        nightMode = null
        PowerControl.scheduleNightWake(this, null)
        if (!PowerControl.screenOn(this)) PowerControl.wake(this)
        Brightness.apply(this, brightness)
        link?.sendHeartbeat()
    }

    /** Portrait-mounted TVs: lay the stage out tall and turn it a quarter turn. */
    private fun applyOrientation(portrait: Boolean) {
        root.post {
            val w = root.width
            val h = root.height
            if (w == 0 || h == 0) return@post
            val lp = stage.layoutParams as FrameLayout.LayoutParams
            if (portrait) {
                lp.width = h
                lp.height = w
                stage.rotation = 90f
            } else {
                lp.width = ViewGroup.LayoutParams.MATCH_PARENT
                lp.height = ViewGroup.LayoutParams.MATCH_PARENT
                stage.rotation = 0f
            }
            lp.gravity = Gravity.CENTER
            stage.layoutParams = lp
        }
    }

    // ---------- DeviceLink.Listener ----------

    override fun onManifestUpdated(version: String) {
        if (version != manifestVersion) scope.launch { sync() }
    }

    /** Remote commands run one at a time, in the order they came (K8). */
    private val commandQueue = Mutex()

    override fun onCommand(commandId: String, type: String, params: JSONObject?) {
        // A restart waits for a running clearCache or screenshot; lock and unlock never interleave.
        scope.launch { commandQueue.withLock { runCommand(commandId, type, params) } }
    }

    /**
     * Waits for the open screen-off test to end (the alarm, or giving up), learns the result and
     * answers the command once the server is reachable again.
     */
    private suspend fun finishScreenOffTest() {
        val giveUpAt = SystemClock.elapsedRealtime() + PowerControl.TEST_WAKE_MS + PowerControl.TEST_GRACE_MS + 60_000L
        var done: Pair<String, ScreenOffResult>? = null
        while (done == null && SystemClock.elapsedRealtime() < giveUpAt) {
            delay(2_000)
            done = PowerControl.takeResult(this)
        }
        val (id, result) = done ?: return
        // After a minute with the panel off the connection may need a moment to come back.
        repeat(30) { if (link?.connected != true) delay(1_000) }
        link?.sendAck(id, result.works, result.problem)
        link?.sendHeartbeat()
    }

    private suspend fun runCommand(commandId: String, type: String, params: JSONObject?) {
        val l = link
        when (type) {
            "reload" -> {
                val ok = sync()
                l?.sendAck(commandId, ok, if (ok) null else "Could not fetch the playlist from the server")
            }
            "restart" -> {
                l?.sendAck(commandId, true) // reply first: the restart cuts the connection
                offWatch.expect(60_000)
                delay(800)
                DarpanApp.restart(this@MainActivity)
            }
            "clearCache" -> {
                withContext(Dispatchers.IO) { cache.clearAll() }
                val ok = sync()
                l?.sendAck(commandId, ok, if (ok) null else "Files cleared, but the new download could not start")
            }
            "screenshot" -> {
                val shot = Screenshot.capture(this@MainActivity, playback.videoOnScreen)
                if (shot == null) {
                    l?.sendAck(commandId, false, "The TV could not read its screen")
                    return
                }
                shot.videoBlack?.let { black ->
                    val before = Capabilities.report(this@MainActivity).videoInScreenshot
                    val now = BlackFrame.learned(before, black)
                    if (now != before) {
                        Capabilities.learn(this@MainActivity, Capabilities.KEY_VIDEO_SCREENSHOT, now)
                        l?.sendHeartbeat() // the screen page explains the black area right away
                    }
                }
                try {
                    api.uploadScreenshot(commandId, shot.jpeg) // the server records the reply on upload
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    Log.w(TAG, "Screenshot upload failed", e)
                    l?.sendAck(commandId, false, "Upload failed: ${e.message ?: "network error"}")
                }
            }
            "screenOffTest" -> {
                offWatch.expect(PowerControl.TEST_WAKE_MS + PowerControl.TEST_GRACE_MS)
                if (!PowerControl.startTest(this@MainActivity, commandId)) {
                    l?.sendAck(commandId, false, "Kiosk mode is not set up: the app cannot switch the screen off")
                    return
                }
                finishScreenOffTest()
            }
            "reboot" -> {
                if (!PowerControl.canReboot(this@MainActivity)) {
                    l?.sendAck(commandId, false, if (Kiosk.isOwner(this@MainActivity)) "This TV does not allow the app to restart it" else "Kiosk mode is not set up: the app cannot restart the TV")
                    return
                }
                offWatch.expect(5 * 60_000L)
                // The TV refuses at once or starts shutting down; answer in the seconds that are left.
                if (PowerControl.reboot(this@MainActivity)) {
                    l?.sendAck(commandId, true)
                } else {
                    l?.sendAck(commandId, false, "The TV refused to restart")
                    l?.sendHeartbeat()
                }
            }
            "mute", "unmute" -> {
                val problem = AudioControl.setMuted(this@MainActivity, type == "mute")
                l?.sendAck(commandId, problem == null, problem)
                l?.sendHeartbeat()
            }
            "volume" -> {
                val level = params?.optInt("level", -1) ?: -1
                if (level !in 0..100) {
                    l?.sendAck(commandId, false, "No volume level in the command")
                    return
                }
                val problem = AudioControl.setVolume(this@MainActivity, level)
                l?.sendAck(commandId, problem == null, problem)
                l?.sendHeartbeat()
            }
            "kioskUnlock" -> {
                val ok = Kiosk.startMaintenance(this)
                l?.sendAck(commandId, ok, if (ok) null else "Kiosk mode is not set up on this TV")
                l?.sendHeartbeat()
            }
            // Head office takes the TV out of kiosk mode (K7). The server allows these to a super
            // admin with a fresh two-step code only. "kioskLock" puts an exited TV back.
            "kioskExit" -> {
                val ok = Kiosk.exit(this)
                l?.sendAck(commandId, ok, if (ok) null else "Kiosk mode is not set up on this TV")
                link?.sendHeartbeat()
            }
            "kioskRemoveOwner" -> {
                val owner = Kiosk.isOwner(this)
                val ok = owner && Kiosk.removeOwner(this)
                l?.sendAck(commandId, ok, if (ok) null else if (!owner) "Kiosk mode is not set up on this TV" else "The TV refused to give up device owner; it is out of kiosk mode")
                link?.sendHeartbeat()
            }
            "kioskLock" -> {
                val ok = Kiosk.endMaintenance(this)
                l?.sendAck(commandId, ok, if (ok) null else "Kiosk mode is not set up on this TV")
                l?.sendHeartbeat()
            }
            else -> {
                Log.i(TAG, "Command not supported: $type")
                l?.sendAck(commandId, false, "This app version does not support \"$type\"")
            }
        }
    }

    /**
     * The server refused this TV's key. That alone is not proof the screen was removed (a restored
     * server, a wrong answer for a moment), so the ads keep playing and a new pairing code appears
     * in a corner until head office enters it, or until the old key works again.
     */
    override fun onUnauthorized() {
        if (!prefs.paired) {
            // Never had content: the normal full-screen pairing.
            prefs.clearDevice()
            begin()
            return
        }
        if (repair?.isActive == true) return
        link?.close() // stop the live connection retrying with a refused key
        link = null
        val repairer = Repairer(
            oldKeyWorks = {
                try {
                    api.status().paired
                } catch (e: ApiException) {
                    if (e.code == 401 || e.code == 403) false else throw e
                }
            },
            register = { api.register(registerRequest()) },
            statusWith = { token -> api.status(token) },
            pendingToken = { prefs.pendingToken },
            savePending = { r -> prefs.savePending(r.deviceId, r.deviceToken) },
            dropPending = { prefs.clearPending() },
            showCode = { code -> showRepairCode(code) },
        )
        repair = scope.launch {
            if (repairer.run() == Repairer.Outcome.NEW_KEY_PAIRED) prefs.promotePending()
            goLive() // reconnects with whichever key works now
        }
    }

    /** Head office removed this screen: stop showing content and ask to be paired again. */
    override fun onRemoved() {
        stopLive()
        broadcasts.stop()
        playback.stop()
        store.clear()
        stagedStore.clear()
        active = null
        staged = null
        stagedRaw = null
        manifestVersion = null
        prefs.clearDevice()
        begin()
    }

    private fun showRepairCode(code: String?) {
        if (code == null) {
            repairBadge.visibility = View.GONE
        } else {
            repairBadge.text = getString(R.string.repair_badge, "${code.take(3)} ${code.drop(3)}")
            repairBadge.visibility = View.VISIBLE
        }
    }

    override fun onServerDisconnect() {
        scope.launch {
            try {
                api.status()
                delay(5_000)
                link?.reconnect()
            } catch (e: ApiException) {
                if (e.code == 401) onUnauthorized() else link?.reconnect()
            } catch (e: Exception) {
                link?.reconnect()
            }
        }
    }

    /** How closely this TV keeps to the shared timeline, for the screen page (docs: SYNC_DESIGN.md, section 6). */
    private fun syncReport(): JSONObject {
        val synced = playback.syncing && SyncClock.synced
        return JSONObject()
            .put("mode", if (synced) "synced" else "free")
            .put("offsetErrorMs", SyncClock.errorMs() ?: JSONObject.NULL)
            .put("driftMs", if (synced) playback.driftMs ?: JSONObject.NULL else JSONObject.NULL)
            .put("clockCertain", TrustedClock.certain)
    }

    override fun heartbeat(): JSONObject {
        val mem = ActivityManager.MemoryInfo()
        (getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager).getMemoryInfo(mem)
        return JSONObject()
            .put("currentMediaId", playback.currentMediaId ?: JSONObject.NULL)
            .put("storageFreeBytes", cache.dir.usableSpace)
            .put("storageTotalBytes", cache.dir.totalSpace)
            .put("ramFreeBytes", mem.availMem)
            .put("ramTotalBytes", mem.totalMem)
            .put("appVersion", BuildConfig.VERSION_NAME)
            .put("manifestVersion", manifestVersion ?: "")
            .put("appVersionCode", BuildConfig.VERSION_CODE)
            .put("updateStatus", updater.status ?: JSONObject.NULL)
            .put("kiosk", Kiosk.state(this))
            .put("adbEnabled", Kiosk.adbEnabled(this))
            .put("kioskUntil", Kiosk.maintenanceEndsAt(this)?.let { iso(it) } ?: JSONObject.NULL)
            .put("broadcastId", broadcasts.currentId ?: JSONObject.NULL)
            .put("broadcastStatus", broadcasts.status ?: JSONObject.NULL)
            .put("safeMode", crashes.inSafeMode())
            .put("rescueMode", crashes.inRescue())
            .put("kioskPinSet", prefs.kioskPin != null)
            // Local unlocks and wrong PINs of the last day; the server logs each id once (K1).
            .put(
                "kioskEvents",
                JSONArray(
                    KioskPin.events(this).map {
                        JSONObject().put("id", it.id).put("kind", it.kind).put("agoSec", ((System.currentTimeMillis() - it.at) / 1000).coerceAtLeast(0L))
                    },
                ),
            )
            .put("capabilities", JSONObject(heartbeatJson.encodeToString(Capabilities.report(this))))
            .put("status", TvStatus.report(this, nightMode))
            .put("crash", crashes.report()?.let { JSONObject(heartbeatJson.encodeToString(it)) } ?: JSONObject.NULL)
            .put("sync", syncReport())
            // Videos this TV cannot play (its decoder refused them), so head office knows why (DC3).
            .put("unplayable", JSONArray(playback.unplayable.map { JSONObject().put("mediaId", it.mediaId).put("reason", it.reason) }))
            // The screen taken away by the TV itself during display hours (DC9); omitted when none.
            .apply {
                offWatch.report()?.let { r ->
                    put(
                        "tvOff",
                        JSONObject().put("kind", r.kind).put("agoSec", r.agoSec).put("backAgoSec", r.backAgoSec ?: JSONObject.NULL).put("count", r.count),
                    )
                }
            }
            .apply {
                if (::downloader.isInitialized) {
                    val files = downloader.summary
                    put("filesReady", files.ready)
                    put("filesTotal", files.total)
                    put("downloadError", manifestRefused ?: files.lastError ?: JSONObject.NULL)
                }
            }
    }

    // ---------- Screens ----------

    private fun showPairing(code: String?, status: String?) {
        setupPanel.visibility = View.GONE
        idlePanel.visibility = View.GONE
        pairPanel.visibility = View.VISIBLE
        if (code != null) pairCode.text = "${code.take(3)} ${code.drop(3)}"
        pairStatus.text = status ?: "Server: ${prefs.serverUrl}"
    }

    private fun showSetup(message: String?) {
        flow?.cancel()
        stopLive()
        pairPanel.visibility = View.GONE
        setupPanel.visibility = View.VISIBLE
        serverInput.setText(prefs.serverUrl.ifBlank { if (BuildConfig.DEBUG) "http://" else "https://" })
        serverInput.setSelection(serverInput.text.length)
        serverInput.requestFocus()
        setupMessage.text = message ?: ""
    }

    private fun saveServer() {
        val url = normalizeUrl(serverInput.text.toString())
        if (url == null) {
            setupMessage.text = getString(R.string.setup_hint)
            return
        }
        connectButton.isEnabled = false
        setupMessage.text = "Checking $url …"
        scope.launch {
            val ok = api.checkHealth(url)
            connectButton.isEnabled = true
            if (!ok) {
                setupMessage.text = "Could not reach $url. Check the address, and that the TV and the server are on the same network."
                return@launch
            }
            if (url != prefs.serverUrl) {
                // A token from another server is useless here.
                prefs.clearDevice()
                store.clear()
            }
            prefs.serverUrl = url
            (getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager)
                .hideSoftInputFromWindow(serverInput.windowToken, 0)
            setupPanel.visibility = View.GONE
            begin()
        }
    }

    /**
     * Same for every start of the app until the TV reboots: Android's boot counter where the TV has
     * one, else a value kept for this process only (a crash then just leaves older plays flagged).
     */
    private fun bootId(): String {
        val count = android.provider.Settings.Global.getInt(contentResolver, "boot_count", -1)
        return if (count >= 0) "boot-$count" else "run-${java.util.UUID.randomUUID()}"
    }

    private fun parseIso(s: String): Long? = try {
        SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }.parse(s)?.time
    } catch (e: Exception) {
        null
    }

    /** Release builds accept only https addresses (see ServerAddress). */
    private fun normalizeUrl(input: String): String? = ServerAddress.normalize(input, allowHttp = BuildConfig.DEBUG)

    @Suppress("DEPRECATION")
    private fun resolution(): String {
        val dm = DisplayMetrics()
        windowManager.defaultDisplay.getRealMetrics(dm)
        return "${maxOf(dm.widthPixels, dm.heightPixels)}x${minOf(dm.widthPixels, dm.heightPixels)}"
    }

    @Suppress("DEPRECATION")
    private fun hideSystemUi() {
        window.decorView.systemUiVisibility = (
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY or
                View.SYSTEM_UI_FLAG_FULLSCREEN or
                View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
                View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
                View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
            )
    }

    private fun iso(ms: Long): String =
        SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }.format(ms)

    companion object {
        /** On an intent from a wake alarm: the panel may be switched on. */
        const val EXTRA_WAKE = "wake"
        private val heartbeatJson = kotlinx.serialization.json.Json { encodeDefaults = true }
        /** True while the activity is on screen; read by the watchdog. */
        @Volatile
        var visible = false
            private set

        /** Kept for the life of the process, so a recreated activity still knows (DC9). */
        val offWatch = OffWatch { SystemClock.elapsedRealtime() }

        private const val TAG = "Darpan"
        private const val SYNC_EVERY_MS = 10 * 60_000L
        private const val PLAYLOG_FIRST_MS = 2 * 60_000L
        private const val PLAYLOG_EVERY_MS = 60 * 60_000L
        private const val PLAYLOG_BATCH = 500
    }
}
