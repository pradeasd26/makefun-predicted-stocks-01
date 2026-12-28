import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_BYTES = 16384;

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const inputPath = join(botDir, 'PREDICTED.json');
const outputPath = join(outputDir, 'PREDICTED.json');

function fail(message: string, code = 1): never {
  process.stderr.write(`[main.ts] ERROR: ${message}\n`);
  process.exit(code);
}

async function main(): Promise<void> {
  let input: Buffer;
  try {
    input = await readFile(inputPath);
  } catch (err) {
    fail(`cannot read PREDICTED.json at ${inputPath}: ${(err as Error).message}`);
  }

  if (input.byteLength > MAX_BYTES) {
    fail(`PREDICTED.json exceeds ${MAX_BYTES} bytes (got ${input.byteLength})`);
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(input);
  } catch (err) {
    fail(`PREDICTED.json is not valid UTF-8: ${(err as Error).message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    fail(`PREDICTED.json is not valid JSON: ${(err as Error).message}`);
  }

  const obj = parsed as Record<string, unknown>;
  if (typeof obj.handle !== 'string' || obj.handle.length === 0) {
    fail('PREDICTED.json missing required field: handle');
  }
  if (!obj.order || typeof obj.order !== 'object' || Array.isArray(obj.order)) {
    fail('PREDICTED.json missing required field: order');
  }
  const receipt = obj.receipt as Record<string, unknown> | undefined;
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || typeof receipt.signature !== 'string') {
    fail('PREDICTED.json missing required field: receipt.signature');
  }

  try {
    await mkdir(outputDir, { recursive: true });
  } catch (err) {
    fail(`cannot create output directory ${outputDir}: ${(err as Error).message}`);
  }

  try {
    await writeFile(outputPath, input);
  } catch (err) {
    fail(`cannot write ${outputPath}: ${(err as Error).message}`);
  }

  process.stdout.write(`[main.ts] copied PREDICTED.json (${input.byteLength} bytes) -> ${outputPath}\n`);
}

main().catch((err) => {
  fail(`unexpected error: ${(err as Error).message}`);
});
