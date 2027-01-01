// The only persistent reader settings. Storage can be blocked or full;
// neither should prevent changing the controls for the current session.
type Preference = "voice" | "speed";

export function preference(name: Preference) {
  try {
    return localStorage.getItem("read." + name);
  } catch {
    return null;
  }
}

export function savePreference(name: Preference, value: string | null) {
  try {
    const key = "read." + name;
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Keep the in-memory selection.
  }
}

export function clearPreferences() {
  savePreference("voice", null);
  savePreference("speed", null);
}
