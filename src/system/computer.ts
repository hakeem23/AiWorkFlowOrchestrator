/** The app runs on Windows and on macOS. */
export const MAC = process.platform === 'darwin'
export const SYSTEM = MAC ? 'macOS' : 'Windows'
