import fs from 'fs';
import path from 'path';
import cp from 'child_process';
import { c, g } from './theme.js';

/**
 * Represents the payload structure for a processed image file.
 */
export interface ImagePayload {
  path: string;      // Absolute path to the image file
  base64: string;    // Base64 encoded string of the image content
  mimeType: string;  // MIME type of the image (e.g., 'image/png')
  size: number;      // Size of the image file in bytes
}

// Set of supported image file extensions for fast O(1) lookup
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg']);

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
export function loadImagePayload(filePath: string): ImagePayload | null {
  try {
    // Resolve the absolute path relative to the current working directory
    const resolved = path.resolve(process.cwd(), filePath);
    
    // Check if file exists and is actually a file (not a directory)
    if (!fs.existsSync(resolved)) return null;

    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return null;

    // Verify the file has a supported image extension
    if (!isImageFile(resolved)) return null;

    // Limit image size to 15MB for API safety
    if (stat.size > 15 * 1024 * 1024) {
      console.log(`\n  ${c.warn(g.warn)} ${c.dim(`${filePath} is over 15 MB`)} ${c.faint('skipping')}\n`);
      return null;
    }

    // Read file buffer and convert to base64 string
    const buffer = fs.readFileSync(resolved);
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
 * Captures an image directly from the system clipboard across Windows, macOS, and Linux.
 * Saves the extracted image as a PNG file and returns its absolute path.
 * 
 * @param customOutDir - Optional custom directory to save the screenshot. Defaults to `.iubcli/screenshots` in the CWD.
 * @returns The absolute path to the saved PNG file, or null if no image was found or extraction failed.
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
          timeout: 5000,      // 5 second timeout
          windowsHide: true,  // Hide the PowerShell console window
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
    // Attempt to use `pngpaste` first (requires external installation, but is highly reliable)
    try {
      cp.execSync(`pngpaste "${outPath}"`, { stdio: 'ignore', timeout: 3000 });
      if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) return outPath;
    } catch {
      // Ignore pngpaste failure, fallback to native AppleScript
    }

    // Fallback: Native AppleScript to extract PNG data from clipboard
    const osascript = `
      set outPath to POSIX file "${outPath}"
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
      const res = cp.execSync(`osascript -e '${osascript.replace(/'/g, "'\\''")}'`, {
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
    // Attempt to use `xclip` (common in X11 environments)
    try {
      cp.execSync(`xclip -selection clipboard -t image/png -o > "${outPath}"`, {
        shell: '/bin/bash',
        stdio: 'ignore',
        timeout: 3000,
      });
      if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) return outPath;
    } catch {
      // Ignore xclip failure, fallback to wl-paste
    }

    // Fallback: Attempt to use `wl-paste` (common in Wayland environments)
    try {
      cp.execSync(`wl-paste -t image/png > "${outPath}"`, {
        shell: '/bin/bash',
        stdio: 'ignore',
        timeout: 3000,
      });
      if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) return outPath;
    } catch {
      // Return null if both Linux clipboard tools fail or are not installed
      return null;
    }
  }

  // Return null if no image was found or saved successfully across all platforms
  return null;
}