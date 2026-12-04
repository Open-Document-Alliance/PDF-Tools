// Loaded with --import: the process reports macOS, so the renderer policy
// falls back to the system renderer when the native canvas is unavailable.
Object.defineProperty(process, "platform", { value: "darwin" });
