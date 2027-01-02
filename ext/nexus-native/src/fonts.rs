#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
use std::process::Command;

use std::collections::BTreeMap;

use nsh_core::prelude::*;

/// Read-only system font family enumeration.
#[module]
pub struct SystemFonts;

#[module]
impl SystemFonts {
    /// Returns deduplicated, case-insensitively sorted system font family names
    /// on a background worker thread so UI rendering never stalls.
    pub async fn list_families() -> Vec<String> {
        crate::blocking::run_on_thread(|| query_host_font_families().unwrap_or_default()).await
    }
}

fn query_host_font_families() -> Option<Vec<String>> {
    #[cfg(target_os = "linux")]
    {
        let out = Command::new("fc-list")
            .args([":", "family"])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        Some(parse_fc_list_output(&text))
    }

    #[cfg(target_os = "macos")]
    {
        let out = Command::new("atsutil")
            .args(["fonts", "-list"])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        Some(parse_macos_font_list(&text))
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;

        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut combined = String::new();
        for key in [
            r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts",
            r"HKCU\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts",
        ] {
            if let Ok(out) = Command::new("reg")
                .args(["query", key])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
                && out.status.success()
            {
                combined.push_str(&String::from_utf8_lossy(&out.stdout));
                combined.push('\n');
            }
        }
        if combined.is_empty() {
            return None;
        }
        Some(parse_windows_reg_fonts(&combined))
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        None
    }
}

fn insert_family(seen: &mut BTreeMap<String, String>, raw: &str) {
    let trimmed = raw.trim().trim_matches('"');
    if trimmed.is_empty() || trimmed.starts_with('.') || trimmed.contains('\u{FFFD}') {
        return;
    }
    let key = trimmed.to_lowercase();
    seen.entry(key).or_insert_with(|| trimmed.to_owned());
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn parse_fc_list_output(raw: &str) -> Vec<String> {
    let mut seen: BTreeMap<String, String> = BTreeMap::new();
    for line in raw.lines() {
        for part in line.split(',') {
            insert_family(&mut seen, part);
        }
    }
    seen.into_values().collect()
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn parse_macos_font_list(raw: &str) -> Vec<String> {
    let mut seen: BTreeMap<String, String> = BTreeMap::new();
    let mut in_families = false;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.eq_ignore_ascii_case("System Families:") {
            in_families = true;
            continue;
        }
        if trimmed.eq_ignore_ascii_case("System Fonts:") {
            break;
        }
        if !in_families {
            continue;
        }
        insert_family(&mut seen, trimmed);
    }
    seen.into_values().collect()
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn parse_windows_reg_fonts(raw: &str) -> Vec<String> {
    let mut seen: BTreeMap<String, String> = BTreeMap::new();
    for line in raw.lines() {
        let Some((left, _)) = line.split_once("REG_SZ") else {
            continue;
        };
        let mut name = left.trim();
        for suffix in ["(TrueType)", "(OpenType)", "(All res)"] {
            if let Some(stripped) = name.strip_suffix(suffix) {
                name = stripped.trim();
            }
        }
        insert_family(&mut seen, name);
    }
    seen.into_values().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_deduplicates_fc_list_families() {
        let sample = "Noto Sans CJK SC,Noto Sans CJK SC Regular\nInter\ninter\n.LastResort\nBad\u{FFFD}Font\nJetBrains Mono,JetBrains Mono NL\n";
        let list = parse_fc_list_output(sample);
        assert_eq!(
            list,
            vec![
                "Inter",
                "JetBrains Mono",
                "JetBrains Mono NL",
                "Noto Sans CJK SC",
                "Noto Sans CJK SC Regular",
            ]
        );
    }

    #[test]
    fn parses_macos_and_windows_font_outputs() {
        let mac =
            "System Families:\n  PingFang SC\n  .SF NS\n  Inter\nSystem Fonts:\n  Inter-Regular\n";
        assert_eq!(parse_macos_font_list(mac), vec!["Inter", "PingFang SC"]);

        let win = "    Segoe UI (TrueType)    REG_SZ    segoeui.ttf\n    Cascadia Mono (TrueType)    REG_SZ    CascadiaMono.ttf\n";
        assert_eq!(
            parse_windows_reg_fonts(win),
            vec!["Cascadia Mono", "Segoe UI"]
        );
    }
}
