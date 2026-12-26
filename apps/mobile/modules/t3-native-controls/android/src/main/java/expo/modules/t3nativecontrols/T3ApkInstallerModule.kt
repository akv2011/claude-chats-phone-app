package expo.modules.t3nativecontrols

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import androidx.core.content.ContextCompat
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File

/**
 * Installs a downloaded build of the "chats" app over itself (it is not on a store). Through a
 * PackageInstaller session, Android 12+ updates an app with no prompt once the app installed its
 * current version itself and holds UPDATE_PACKAGES_WITHOUT_USER_ACTION. Otherwise Android asks:
 * the confirm screen opens when [allowPrompt] (the app is in front); from the background it would
 * be blocked, so the session is dropped and the app offers the update next time it is open.
 */
class T3ApkInstallerModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3ApkInstaller")

    Function("install") { fileUri: String, allowPrompt: Boolean ->
      val context = appContext.reactContext ?: throw Exceptions.ReactContextLost()
      val file = File(Uri.parse(fileUri).path ?: throw IllegalArgumentException("Not a file URI: $fileUri"))
      val installer = context.packageManager.packageInstaller
      val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
      if (Build.VERSION.SDK_INT >= 31) {
        params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
      }
      val sessionId = installer.createSession(params)
      val action = "${context.packageName}.APK_INSTALL_STATUS.$sessionId"
      val receiver = object : BroadcastReceiver() {
        override fun onReceive(receiverContext: Context, intent: Intent) {
          val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
          if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            val confirm = if (Build.VERSION.SDK_INT >= 33) {
              intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
            } else {
              @Suppress("DEPRECATION") intent.getParcelableExtra(Intent.EXTRA_INTENT)
            }
            if (allowPrompt && confirm != null) {
              receiverContext.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
              return // the result arrives in a later broadcast
            }
            runCatching { installer.abandonSession(sessionId) }
          }
          runCatching { receiverContext.unregisterReceiver(this) }
        }
      }
      ContextCompat.registerReceiver(context, receiver, IntentFilter(action), ContextCompat.RECEIVER_NOT_EXPORTED)
      try {
        installer.openSession(sessionId).use { session ->
          file.inputStream().use { input ->
            session.openWrite("base.apk", 0, file.length()).use { output ->
              input.copyTo(output)
              session.fsync(output)
            }
          }
          val callback = PendingIntent.getBroadcast(
            context,
            sessionId,
            Intent(action).setPackage(context.packageName),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
          )
          session.commit(callback.intentSender)
        }
      } catch (error: Exception) {
        runCatching { installer.abandonSession(sessionId) }
        runCatching { context.unregisterReceiver(receiver) }
        throw error
      }
    }
  }
}
