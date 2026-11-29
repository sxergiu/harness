/**
 * Pictures dropped or pasted into a prompt box. Each is uploaded on arrival and
 * the prompt names where it landed, for the agent to `Read` — never Claude
 * Code's own Ctrl+V, which reads the OS clipboard at the moment of the key and
 * so races whatever the human copies next.
 */

/** What the model reads. Anything else the browser can decode goes up as PNG. */
const READABLE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export interface Paste {
  /** Absolute, on the server — what the prompt names. */
  path: string;
  /** A local object URL for the chip's thumbnail; revoke it when the chip goes. */
  thumb: string;
}

/** The image files a paste or a drop carries; empty when it carries none. */
export function imagesIn(data: DataTransfer | null): File[] {
  if (!data) return [];
  return [...data.files].filter((f) => f.type.startsWith('image/'));
}

export async function upload(file: File): Promise<Paste> {
  const blob = READABLE.has(file.type) ? file : await asPng(file);
  const res = await fetch('/api/pastes', { method: 'POST', headers: { 'content-type': blob.type }, body: blob });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? res.statusText);
  const { path } = (await res.json()) as { path: string };
  return { path, thumb: URL.createObjectURL(blob) };
}

/** The lines a prompt carries for its pictures, after whatever was typed. */
export function withPastes(text: string, pastes: Paste[]): string {
  return [text, ...pastes.map((p) => `[Image: ${p.path}]`)].filter(Boolean).join('\n');
}

/** Redrawn on a canvas, which is how a bmp, an avif or a clipboard tiff becomes something the model reads. */
async function asPng(file: File): Promise<Blob> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`this browser cannot read a ${file.type.replace('image/', '')} image`);
  }
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
  bitmap.close();
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('could not convert that image'))), 'image/png');
  });
}
