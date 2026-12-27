import { ZipFile } from 'yazl';

type TestEntry = { path: string; text: string; mode?: number };

export async function makeZip(entries: TestEntry[]): Promise<Buffer> {
  const zip = new ZipFile();
  for (const { path, text, mode } of entries) {
    zip.addBuffer(Buffer.from(text), path, { mode, compress: false });
  }
  zip.end();
  const buffers: Buffer[] = [];
  for await (const chunk of zip.outputStream) {
    buffers.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(buffers);
}
