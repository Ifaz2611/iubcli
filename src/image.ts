import fs from 'fs';
import os from 'os';
import path from 'path';
import cp from 'child_process';
import chalk from 'chalk';

/**
 * Represents the payload structure for a processed image file.
 */
export interface ImagePayload {
  path: string; // Absolute path to the image file
  base64: string; // Base64 encoded string of the image content
  mimeType: string; // MIME type of the image (e.g., 'image/png')
  size: number; // Size of the image file in bytes
}

// Set of supported image file extensions for fast O(1) lookup
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg']);

/**
 * Detects whether IUB CLI is running inside Termux on Android.
 * Termux sets TERMUX_VERSION and PREFIX points inside com.termux.
 */
export function isTermux(env: NodeJS.ProcessEnv = process.env): boolean {
  if (typeof env.TERMUX_VERSION === 'string' && env.TERMUX_VERSION.trim().length > 0) {
    return true;
  }
  return typeof env.PREFIX === 'string' && env.PREFIX.includes('com.termux');
}

/**
 * Expands a user-supplied image path (quotes, file:// URI, ~) into a local path.
 */
export function resolveImagePath(rawPath: string): string {
  let value = rawPath.trim();
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    value = value.slice(1, -1).trim();
  }
  if (/^file:\/\//i.test(value)) {
    try {
      value = decodeURIComponent(value.replace(/^file:\/\//i, ''));
    } catch {
      value = value.replace(/^file:\/\//i, '');
    }
  }
  if (value === '~') {
    return os.homedir();
  }
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    value = path.join(os.homedir(), value.slice(2));
  }
  return path.isAbsolute(value) ? value : path.resolve(process.cwd(), value);
}

/**
 * Checks if a given file path has a supported image extension.
 * @param filePath - The path to the file to check.
 * @returns True if the file is a supported image, false otherwise.
 */
export function isImageFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return IMAGE_EXTENSIONS.has(ext);
}

/**
 * Determines the MIME type of an image based on its file extension.
 * @param filePath - The path to the image file.
 * @returns The corresponding MIME type string, defaults to 'image/png' if unknown.
 */
export function getImageMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.bmp':
      return 'image/bmp';
    case '.svg':
      return 'image/svg+xml';
    default:
      return 'image/png'; // Safe fallback MIME type
  }
}

/**
 * Reads an image file from disk and returns a base64 encoded payload.
 * Validates file existence, type, and enforces a 15MB size limit for API safety.
 *
 * @param filePath - The relative or absolute path to the image file.
 * @returns An ImagePayload object if successful, or null if the file is invalid, missing, or too large.
 */
function hasValidImageSignature(filePath: string, buffer: Buffer): boolean {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.png':
      return (
        buffer.length >= 8 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47 &&
        buffer[4] === 0x0d &&
        buffer[5] === 0x0a &&
        buffer[6] === 0x1a &&
        buffer[7] === 0x0a
      );
    case '.jpg':
    case '.jpeg':
      return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case '.gif': {
      const head = buffer.subarray(0, 6).toString('ascii');
      return head === 'GIF87a' || head === 'GIF89a';
    }
    case '.webp':
      return (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    case '.bmp':
      return buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d;
    case '.svg': {
      const head = buffer
        .subarray(0, Math.min(buffer.length, 4096))
        .toString('utf-8')
        .toLowerCase();
      return head.includes('<svg');
    }
    default:
      return false;
  }
}

export function loadImagePayload(filePath: string): ImagePayload | null {
  try {
    // Resolve the absolute path (supports ~, quotes, file:// URIs, and relative paths)
    const resolved = resolveImagePath(filePath);

    // Check if file exists and is actually a file (not a directory)
    if (!fs.existsSync(resolved)) return null;

    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return null;

    // Verify the file has a supported image extension
    if (!isImageFile(resolved)) return null;

    // Limit image size to 15MB for API safety
    if (stat.size > 15 * 1024 * 1024) {
      console.log(chalk.yellow(`\nImage "${filePath}" is larger than 15MB. Skipping.\n`));
      return null;
    }

    // Read file buffer and convert to base64 string. Validate the file's magic
    // bytes so a renamed/symlinked non-image file (e.g. config secrets) cannot
    // be exfiltrated by giving it an image extension.
    const buffer = fs.readFileSync(resolved);
    if (!hasValidImageSignature(resolved, buffer)) return null;
    const base64 = buffer.toString('base64');
    const mimeType = getImageMimeType(resolved);

    return {
      path: resolved,
      base64,
      mimeType,
      size: stat.size,
    };
  } catch {
    // Return null on any unexpected read/parse errors to prevent app crashes
    return null;
  }
}

/**
 * Common Termux/Android directories where screenshots and downloaded images land.
 */
const TERMUX_STORAGE_DIRS = [
  path.join(os.homedir(), 'storage', 'pictures'),
  path.join(os.homedir(), 'storage', 'pictures', 'Screenshots'),
  path.join(os.homedir(), 'storage', 'dcim'),
  path.join(os.homedir(), 'storage', 'dcim', 'Camera'),
  path.join(os.homedir(), 'storage', 'dcim', 'Screenshots'),
  path.join(os.homedir(), 'storage', 'downloads'),
  '/sdcard/Pictures',
  '/sdcard/Pictures/Screenshots',
  '/sdcard/DCIM',
  '/sdcard/DCIM/Camera',
  '/sdcard/DCIM/Screenshots',
  '/sdcard/Download',
  '/storage/emulated/0/Pictures',
  '/storage/emulated/0/Pictures/Screenshots',
  '/storage/emulated/0/DCIM',
  '/storage/emulated/0/DCIM/Camera',
  '/storage/emulated/0/DCIM/Screenshots',
  '/storage/emulated/0/Download',
];

function saveImageCopy(sourcePath: string, outDir: string): string | null {
  try {
    if (!fs.existsSync(sourcePath)) return null;
    const stat = fs.statSync(sourcePath);
    if (!stat.isFile() || stat.size === 0) return null;
    if (!isImageFile(sourcePath)) return null;
    const ext = path.extname(sourcePath).toLowerCase() || '.png';
    const outPath = path.resolve(outDir, `screenshot_${Date.now()}${ext}`);
    fs.copyFileSync(sourcePath, outPath);
    return fs.existsSync(outPath) && fs.statSync(outPath).size > 0 ? outPath : null;
  } catch {
    return null;
  }
}

/**
 * Finds the most recently modified image file in Termux shared storage.
 * Exported for tests and reuse by the Termux fallback path.
 */
export function findLatestTermuxImage(dirs: string[] = TERMUX_STORAGE_DIRS): string | null {
  let latestPath: string | null = null;
  let latestMtime = -1;
  const seen = new Set<string>();

  for (const dir of dirs) {
    let resolvedDir: string;
    try {
      resolvedDir = path.resolve(dir);
      if (seen.has(resolvedDir)) continue;
      seen.add(resolvedDir);
      if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) continue;
    } catch {
      continue;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const candidate = path.join(resolvedDir, entry.name);
      if (!isImageFile(candidate)) continue;
      try {
        const stat = fs.statSync(candidate);
        if (stat.size === 0) continue;
        if (stat.mtimeMs > latestMtime) {
          latestMtime = stat.mtimeMs;
          latestPath = candidate;
        }
      } catch {}
    }
  }

  return latestPath;
}

/**
 * Termux fallback: Termux clipboard API only exposes text, not image data.
 * 1. Read clipboard text via `termux-clipboard-get` and accept it if it points to an image file.
 * 2. Otherwise pick the newest image from shared Termux storage (/sdcard/Pictures, DCIM, Download, ...).
 */
function captureTermuxImage(outDir: string): string | null {
  try {
    const clipText = cp
      .execSync('termux-clipboard-get', {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      .trim();
    if (clipText) {
      const firstLine = clipText.split(/\r?\n/)[0]?.trim() || '';
      if (firstLine && !/^https?:\/\//i.test(firstLine)) {
        const candidate = resolveImagePath(firstLine);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile() && isImageFile(candidate)) {
          const saved = saveImageCopy(candidate, outDir);
          if (saved) return saved;
        }
      }
    }
  } catch {
    // termux-clipboard-get missing (termux-api not installed) or failed; fall through to storage.
  }

  const latest = findLatestTermuxImage();
  if (latest) {
    return saveImageCopy(latest, outDir);
  }
  return null;
}

/**
 * Captures an image directly from the system clipboard across Windows, macOS, Linux, and Termux.
 * Saves the extracted image as an image file and returns its absolute path.
 *
 * @param customOutDir - Optional custom directory to save the screenshot. Defaults to `.iubcli/screenshots` in the CWD.
 * @returns The absolute path to the saved image file, or null if no image was found or extraction failed.
 */
export function captureClipboardImage(customOutDir?: string): string | null {
  // Determine the output directory and ensure it exists
  const outDir = customOutDir || path.resolve(process.cwd(), '.iubcli', 'screenshots');
  try {
    if (!fs.existsSync(outDir)) {
      fs.mkdirSync(outDir, { recursive: true });
    }
  } catch {
    // Ignore directory creation errors (e.g., permission issues), though it may cause later failures
  }

  // ==========================================
  // TERMUX / ANDROID IMPLEMENTATION
  // ==========================================
  if (isTermux()) {
    return captureTermuxImage(outDir);
  }

  // Generate a unique filename using the current timestamp
  const filename = `screenshot_${Date.now()}.png`;
  const outPath = path.resolve(outDir, filename);

  // ==========================================
  // WINDOWS IMPLEMENTATION
  // ==========================================
  if (process.platform === 'win32') {
    // Windows PowerShell clipboard extraction script
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms',
      'Add-Type -AssemblyName System.Drawing',
      // Check if clipboard contains an image object
      'if ([System.Windows.Forms.Clipboard]::ContainsImage()) {',
      '    $img = [System.Windows.Forms.Clipboard]::GetImage()',
      // Save image to the specified path (escape single quotes for PowerShell safety)
      `    $img.Save('${outPath.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)`,
      '    Write-Output "OK_IMAGE"',
      // Fallback: Check if clipboard contains a list of dropped files
      '} elseif ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) {',
      '    $files = [System.Windows.Forms.Clipboard]::GetFileDropList()',
      '    foreach ($f in $files) {',
      '        $ext = [System.IO.Path]::GetExtension($f).ToLower()',
      // If the dropped file is a supported image, copy it to the output path
      "        if ($ext -in @('.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif')) {",
      `            Copy-Item -Path $f -Destination '${outPath.replace(/'/g, "''")}'`,
      '            Write-Output "OK_FILE"',
      '            break',
      '        }',
      '    }',
      '} else {',
      '    Write-Output "NO_IMAGE"',
      '}',
    ].join('\r\n');

    try {
      // Execute the PowerShell script synchronously
      const res = cp
        .execSync('powershell -NoProfile -NonInteractive -Command -', {
          input: psScript,
          encoding: 'utf8',
          timeout: 5000, // 5 second timeout
          windowsHide: true, // Hide the PowerShell console window
        })
        .trim();

      // Verify success output and ensure the file was actually created on disk
      if ((res.includes('OK_IMAGE') || res.includes('OK_FILE')) && fs.existsSync(outPath)) {
        return outPath;
      }
    } catch {
      // Return null if PowerShell execution fails or times out
      return null;
    }
  }
  // ==========================================
  // MACOS IMPLEMENTATION
  // ==========================================
  else if (process.platform === 'darwin') {
    // Attempt to use `pngpaste` first (requires external installation, but is highly reliable).
    // Invoke via argument array (no shell) so unusual directory names cannot inject commands.
    try {
      const res = cp.spawnSync('pngpaste', [outPath], {
        stdio: 'ignore',
        timeout: 3000,
      });
      if (res.status === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 0)
        return outPath;
    } catch {
      // Ignore pngpaste failure, fallback to native AppleScript
    }

    // Fallback: Native AppleScript to extract PNG data from clipboard
    const escapedOutPath = outPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const osascript = `
      set outPath to POSIX file "${escapedOutPath}"
      try
        set pngData to the clipboard as «class PNGf»
        set f to open for access outPath with write permission
        write pngData to f
        close access f
        return "OK"
      on error
        return "NO"
      end try
    `;
    try {
      const res = cp.execFileSync('osascript', ['-e', osascript], {
        encoding: 'utf8',
        timeout: 4000, // 4 second timeout
      });
      // Verify success output and ensure file has content
      if (res.includes('OK') && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
        return outPath;
      }
    } catch {
      // Return null if AppleScript execution fails
      return null;
    }
  }
  // ==========================================
  // LINUX IMPLEMENTATION
  // ==========================================
  else {
    // Attempt to use `xclip` (common in X11 environments).
    // Capture stdout in-process instead of shell redirection to avoid shell injection.
    try {
      const res = cp.spawnSync('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o'], {
        timeout: 3000,
        maxBuffer: 20 * 1024 * 1024,
      });
      if (res.status === 0 && res.stdout && res.stdout.length > 0) {
        fs.writeFileSync(outPath, res.stdout);
        if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) return outPath;
      }
    } catch {
      // Ignore xclip failure, fallback to wl-paste
    }

    // Fallback: Attempt to use `wl-paste` (common in Wayland environments)
    try {
      const res = cp.spawnSync('wl-paste', ['-t', 'image/png'], {
        timeout: 3000,
        maxBuffer: 20 * 1024 * 1024,
      });
      if (res.status === 0 && res.stdout && res.stdout.length > 0) {
        fs.writeFileSync(outPath, res.stdout);
        if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) return outPath;
      }
    } catch {
      // Return null if both Linux clipboard tools fail or are not installed
      return null;
    }
  }

  // Return null if no image was found or saved successfully across all platforms
  return null;
}
