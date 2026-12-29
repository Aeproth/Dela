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

# Preserve Firebase Messaging service and Dela FCM components under R8 Full Mode
-keep class * extends com.google.firebase.messaging.FirebaseMessagingService {
    <init>();
    public void onMessageReceived(com.google.firebase.messaging.RemoteMessage);
    public void onNewToken(java.lang.String);
    public void onDeletedMessages();
}

# Preserve Dela native Android plugin, WorkManager workers, FCM service, AppWidgetProvider, Service, and Receiver
-keep class com.dela.app.DelaAndroidPlugin { *; }
-keep class com.dela.app.DelaSyncWorker { *; }
-keep class com.dela.app.DelaApplyAckSyncWorker { *; }
-keep class com.dela.app.DelaWallpaperRevertWorker { *; }
-keep class com.dela.app.DelaRevertAckSyncWorker { *; }
-keep class com.dela.app.DelaStickyNoteFetchWorker { *; }
-keep class com.dela.app.DelaFcmTokenSyncWorker { *; }
-keep class com.dela.app.DelaLogoutRevocationWorker { *; }
-keep class com.dela.app.DelaFirebaseMessagingService { *; }
-keep class com.dela.app.DelaFcmManager { *; }
-keep class com.dela.app.DelaStickyBoardWidgetProvider { *; }
-keep class com.dela.app.DelaLanSyncService { *; }
-keep class com.dela.app.DelaBootReceiver { *; }
-keep class com.dela.app.DelaRevertAlarmReceiver { *; }
-keep class com.dela.app.DelaDebugFcmReceiver { *; }
-keep class com.dela.app.DelaCameraActivity { *; }
-keep class com.dela.app.MainActivity { *; }
