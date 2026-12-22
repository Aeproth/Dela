use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NotificationResult {
    pub shown: bool,
    pub deduplicated: bool,
    pub suppressed_by_preference: bool,
    pub backend: String,
}

pub struct NotificationManager {
    seen: Mutex<HashMap<String, Instant>>,
    dedup_ttl: Duration,
}

impl NotificationManager {
    pub fn new(dedup_ttl: Duration) -> Self {
        Self {
            seen: Mutex::new(HashMap::new()),
            dedup_ttl,
        }
    }

    pub fn should_dispatch(&self, dedup_key: Option<&str>) -> bool {
        let Some(key) = dedup_key else {
            return true;
        };
        if key.is_empty() {
            return true;
        }
        let now = Instant::now();
        let mut guard = self.seen.lock().expect("notification dedup lock");
        guard.retain(|_, ts| now.duration_since(*ts) < self.dedup_ttl);
        if guard.contains_key(key) {
            return false;
        }
        guard.insert(key.to_string(), now);
        true
    }

    pub fn notify(
        &self,
        title: &str,
        body: &str,
        dedup_key: Option<&str>,
        hero_image_path: Option<&Path>,
        enabled: bool,
    ) -> Result<NotificationResult, String> {
        if !enabled {
            return Ok(NotificationResult {
                shown: false,
                deduplicated: false,
                suppressed_by_preference: true,
                backend: "preference-disabled".into(),
            });
        }

        if !self.should_dispatch(dedup_key) {
            return Ok(NotificationResult {
                shown: false,
                deduplicated: true,
                suppressed_by_preference: false,
                backend: "deduplicated".into(),
            });
        }

        #[cfg(target_os = "windows")]
        {
            let backend =
                crate::platform::windows::show_toast_notification(title, body, hero_image_path)?;
            Ok(NotificationResult {
                shown: true,
                deduplicated: false,
                suppressed_by_preference: false,
                backend,
            })
        }

        #[cfg(target_os = "macos")]
        {
            let backend =
                crate::platform::macos::show_notification(title, body, hero_image_path)?;
            Ok(NotificationResult {
                shown: true,
                deduplicated: false,
                suppressed_by_preference: false,
                backend,
            })
        }

        #[cfg(target_os = "linux")]
        {
            let backend =
                crate::platform::linux::show_notification(title, body, hero_image_path)?;
            Ok(NotificationResult {
                shown: true,
                deduplicated: false,
                suppressed_by_preference: false,
                backend,
            })
        }

        #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
        {
            let _ = (title, body, hero_image_path);
            Ok(NotificationResult {
                shown: false,
                deduplicated: false,
                suppressed_by_preference: false,
                backend: "unsupported".into(),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deduplicates_identical_keys_and_respects_disabled_preference() {
        let mgr = NotificationManager::new(Duration::from_secs(60));
        let disabled = mgr
            .notify("Test", "Body", Some("k1"), None, false)
            .expect("disabled notify");
        assert!(!disabled.shown);
        assert!(disabled.suppressed_by_preference);

        assert!(mgr.should_dispatch(Some("sticky:1")));
        assert!(!mgr.should_dispatch(Some("sticky:1")));
        assert!(mgr.should_dispatch(Some("sticky:2")));
    }
}
