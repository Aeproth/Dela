# Preserve Tauri v2 Mobile plugin annotations and reflection-invoked @Command methods
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod,RuntimeVisibleAnnotations
-keep @app.tauri.annotation.TauriPlugin class * { *; }
-keepclassmembers class * {
    @app.tauri.annotation.Command *;
    @app.tauri.annotation.ActivityCallback *;
    @app.tauri.annotation.PermissionCallback *;
}
-keep class app.tauri.** { *; }

# Preserve Room generated RoomDatabase implementations and their no-arg constructors under R8 Full Mode
# (Prevents NoSuchMethodException: androidx.work.impl.WorkDatabase_Impl.<init> [] at app startup)
-keep class * extends androidx.room.RoomDatabase {
    <init>();
}
-keep class androidx.work.impl.WorkDatabase { *; }
-keep class androidx.work.impl.WorkDatabase_Impl { *; }

# Preserve Jetpack WorkManager & App Startup reflection entrypoints under R8 Full Mode
-keep class * extends androidx.startup.Initializer {
    <init>();
}
-keep class androidx.work.WorkManagerInitializer {
    <init>();
}
-keep class * extends androidx.work.ListenableWorker {
    public <init>(android.content.Context, androidx.work.WorkerParameters);
}
-keep class androidx.work.WorkerParameters { *; }
-keep class * extends androidx.work.InputMerger {
    <init>();
}

# Preserve Firebase Messaging service and Pane FCM components under R8 Full Mode
-keep class * extends com.google.firebase.messaging.FirebaseMessagingService {
    <init>();
    public void onMessageReceived(com.google.firebase.messaging.RemoteMessage);
    public void onNewToken(java.lang.String);
    public void onDeletedMessages();
}

# Preserve Pane native Android plugin, WorkManager workers, FCM service, AppWidgetProvider, Service, and Receiver
-keep class com.pane.app.PaneAndroidPlugin { *; }
-keep class com.pane.app.PaneSyncWorker { *; }
-keep class com.pane.app.PaneApplyAckSyncWorker { *; }
-keep class com.pane.app.PaneWallpaperRevertWorker { *; }
-keep class com.pane.app.PaneRevertAckSyncWorker { *; }
-keep class com.pane.app.PaneStickyNoteFetchWorker { *; }
-keep class com.pane.app.PaneFcmTokenSyncWorker { *; }
-keep class com.pane.app.PaneLogoutRevocationWorker { *; }
-keep class com.pane.app.PaneFirebaseMessagingService { *; }
-keep class com.pane.app.PaneFcmManager { *; }
-keep class com.pane.app.PaneStickyBoardWidgetProvider { *; }
-keep class com.pane.app.PaneLanSyncService { *; }
-keep class com.pane.app.PaneBootReceiver { *; }
-keep class com.pane.app.PaneRevertAlarmReceiver { *; }
-keep class com.pane.app.PaneDebugFcmReceiver { *; }
-keep class com.pane.app.PaneCameraActivity { *; }
-keep class com.pane.app.MainActivity { *; }
