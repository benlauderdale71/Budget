package com.budgetcents.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
import java.util.UUID

class MileageService : Service() {
    companion object {
        internal const val stopAction = "com.budgetcents.app.MILEAGE_STOP"
        private const val channel = "mileage_capture"
        private const val notificationId = 5939
        @Volatile internal var runningScope: Pair<String, String>? = null
            private set
        @Volatile internal var error: String? = null
            private set
    }

    private lateinit var store: Store
    private lateinit var locations: LocationManager
    private val handler = Handler(Looper.getMainLooper())
    private var scope: Pair<String, String>? = null
    private var endsAt = 0L
    private var previous: Location? = null
    private var movedAt = 0L
    private var startedAt = 0L
    private var measured = 0.0
    private var movingSegments = 0
    private var discardedFixes = 0

    private fun authorized() = scope?.let { (owner, household) ->
        store.token != null && store.userId == owner && store.householdId == household
    } == true

    private val monitor = object : Runnable {
        override fun run() {
            val now = SystemClock.elapsedRealtime()
            if (!authorized() || now >= endsAt ||
                checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
                if (!authorized()) discardSegment()
                endSession()
                return
            }
            if (startedAt > 0 && now - movedAt >= 180_000) finishSegment()
            handler.postDelayed(this, 15_000)
        }
    }

    private val listener = object : LocationListener {
        override fun onLocationChanged(location: Location) = acceptFix(location)
        override fun onProviderEnabled(provider: String) {}
        override fun onProviderDisabled(provider: String) {
            error = "Device location was turned off. Start trip detection again after enabling location."
            endSession()
        }
        @Deprecated("Required on Android before API 29")
        override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {}
    }

    private fun acceptFix(next: Location) {
        if (!authorized()) {
            discardSegment()
            endSession()
            return
        }
        val elapsed = next.elapsedRealtimeNanos / 1_000_000
        if (!next.hasAccuracy() || next.accuracy > 30 || SystemClock.elapsedRealtime() - elapsed > 20_000) return
        val last = previous
        previous = next
        if (last == null) return
        val delta = (next.elapsedRealtimeNanos - last.elapsedRealtimeNanos) / 1_000_000_000.0
        val meters = last.distanceTo(next).toDouble()
        if (delta <= 0 || delta > 60 || meters / delta > 75) {
            if (startedAt > 0) discardedFixes++
            return
        }
        val speed = if (next.hasSpeed()) next.speed.toDouble() else meters / delta
        if (speed < 3.5 || meters < 12 || meters < (last.accuracy + next.accuracy) / 2) {
            if (movingSegments < 2) discardSegment()
            return
        }
        if (startedAt == 0L) startedAt = last.time
        movedAt = elapsed
        movingSegments++
        measured += meters
    }

    override fun onCreate() {
        super.onCreate()
        store = Store(this)
        locations = getSystemService(LocationManager::class.java)
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(channel, "Mileage recording", NotificationManager.IMPORTANCE_LOW)
        )
    }

    @SuppressLint("MissingPermission")
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == stopAction) {
            endSession()
            return START_NOT_STICKY
        }
        if (runningScope != null) return START_NOT_STICKY
        val owner = intent?.getStringExtra("owner").orEmpty()
        val household = intent?.getStringExtra("household").orEmpty()
        scope = owner to household
        error = null
        if (owner.isBlank() || household.isBlank() || !authorized() ||
            checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            error = "Allow precise location and sign in before starting trip detection."
            endSession()
            return START_NOT_STICKY
        }
        try {
            if (!locations.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                error = "Turn on device location before starting trip detection."
                endSession()
                return START_NOT_STICKY
            }
            val stop = PendingIntent.getService(this, 0, Intent(this, MileageService::class.java).setAction(stopAction),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            val notice = Notification.Builder(this, channel).setSmallIcon(android.R.drawable.ic_menu_mylocation)
                .setContentTitle("Budget HQ Pro trip detection").setContentText("Detecting trips for your review. Tap Stop to end recording.")
                .setContentIntent(open).setOngoing(true).addAction(Notification.Action.Builder(null, "Stop", stop).build()).build()
            if (Build.VERSION.SDK_INT >= 29) startForeground(notificationId, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
            else startForeground(notificationId, notice)
            runningScope = scope
            endsAt = SystemClock.elapsedRealtime() + 12 * 3_600_000L
            locations.requestLocationUpdates(LocationManager.GPS_PROVIDER, 5_000L, 5f, listener, Looper.getMainLooper())
            handler.post(monitor)
        } catch (_: RuntimeException) {
            error = "Trip detection could not start. Open Mileage and verify permissions and location."
            endSession()
        }
        return START_NOT_STICKY
    }

    private fun discardSegment() {
        startedAt = 0
        movedAt = 0
        measured = 0.0
        movingSegments = 0
        discardedFixes = 0
    }

    private fun finishSegment() {
        val (owner, household) = scope ?: return
        if (authorized() && startedAt > 0 && movingSegments >= 2 && measured in 200.0..1_000_000.0) {
            val raw = store.mileageDrafts(owner, household)
            val drafts = JSONArray().put(JSONObject()
                .put("id", UUID.randomUUID().toString())
                .put("date", Instant.ofEpochMilli(startedAt).atZone(ZoneId.systemDefault()).toLocalDate().toString())
                .put("meters", measured).put("gaps", discardedFixes))
            for (i in 0 until minOf(raw.length(), 49)) drafts.put(raw.getJSONObject(i))
            store.saveMileageDrafts(owner, household, drafts)
        }
        discardSegment()
        previous = null
    }

    private fun endSession() {
        finishSegment()
        handler.removeCallbacks(monitor)
        locations.removeUpdates(listener)
        runningScope = null
        scope = null
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        finishSegment()
        handler.removeCallbacks(monitor)
        locations.removeUpdates(listener)
        runningScope = null
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
