// Lê o Pix do QR Code da guia (PDF ou foto), no servidor, sem IA.
//
// Dono 10/12/2026: "em vez de pagar pelo código ou pelo Pix, paga tudo pelo Pix —
// o código pode não vir, o Pix vem sempre". A IA transcrevia o Pix copia-e-cola
// caractere por caractere e errava sempre (nenhuma guia do FGTS ficou com o Pix):
// aqui o QR é decodificado de verdade e só vale com o CRC certo (pixValido).
//
// O PDF da guia traz o QR como imagem JPEG embutida — às vezes partida em duas
// faixas uma embaixo da outra (GRRF da Caixa: 351×248 + 351×104). Por isso tenta
// cada imagem sozinha e também as vizinhas de mesma largura empilhadas.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const WASM = 'zxing_reader-3.1.3.wasm';

interface Detector {
  detect(img: Blob): Promise<Array<{ rawValue: string }>>;
}

let detector: Promise<Detector> | null = null;

function obterDetector(): Promise<Detector> {
  detector ??= (async () => {
    // O leitor (barcode-detector) monta o retângulo do achado com DOMRectReadOnly,
    // que o Node não tem.
    const g = globalThis as { DOMRectReadOnly?: unknown };
    g.DOMRectReadOnly ??= class {
      x: number; y: number; width: number; height: number;
      top: number; left: number; right: number; bottom: number;
      constructor(x = 0, y = 0, w = 0, h = 0) {
        this.x = x; this.y = y; this.width = w; this.height = h;
        this.top = y; this.left = x; this.right = x + w; this.bottom = y + h;
      }
    };
    const { BarcodeDetector, prepareZXingModule } = await import('barcode-detector/ponyfill');
    // wasm do public/ (dev e servidor da Oracle); sem ele, o leitor baixa o mesmo
    // arquivo da CDN dele.
    let wasmBinary: ArrayBuffer | undefined;
    try {
      const b = await readFile(path.join(process.cwd(), 'public', 'zxing', WASM));
      wasmBinary = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
    } catch {
      wasmBinary = undefined;
    }
    await prepareZXingModule({ overrides: wasmBinary ? { wasmBinary } : {}, fireImmediately: true });
    return new BarcodeDetector({ formats: ['qr_code'] }) as unknown as Detector;
  })().catch((e) => {
    detector = null;
    throw e;
  });
  return detector;
}

/** Imagens JPEG embutidas no PDF, na ordem em que aparecem. */
function jpegsDoPdf(buf: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let i = 0;
  while (i < buf.length - 3) {
    if (buf[i] === 0xff && buf[i + 1] === 0xd8 && buf[i + 2] === 0xff) {
      let j = i + 3;
      while (j < buf.length - 1 && !(buf[j] === 0xff && buf[j + 1] === 0xd9)) j++;
      if (j - i > 1_000) out.push(buf.subarray(i, j + 2));
      i = j + 2;
    } else i++;
  }
  return out;
}

async function lerPng(png: Buffer): Promise<string[]> {
  const det = await obterDetector();
  const achados = await det.detect(new Blob([new Uint8Array(png)], { type: 'image/png' }));
  return achados.map((a) => a.rawValue).filter(Boolean);
}

/** Uma imagem, com margem branca (QR colado na borda não é achado). */
async function sozinha(img: Buffer): Promise<Buffer> {
  return sharp(img).flatten({ background: '#fff' }).extend({ top: 24, bottom: 24, left: 24, right: 24, background: '#fff' }).png().toBuffer();
}

/** Imagens de mesma largura empilhadas (QR partido em faixas). */
async function empilhadas(imgs: Array<{ buf: Buffer; w: number; h: number }>): Promise<Buffer> {
  const w = imgs[0]!.w;
  const h = imgs.reduce((s, x) => s + x.h, 0);
  let top = 0;
  const camadas = imgs.map((x) => {
    const c = { input: x.buf, top: top + 24, left: 24 };
    top += x.h;
    return c;
  });
  return sharp({ create: { width: w + 48, height: h + 48, channels: 3, background: '#fff' } })
    .composite(camadas)
    .png()
    .toBuffer();
}

/**
 * Textos de QR Code achados no arquivo da guia. Nunca lança: sem leitor ou sem
 * QR devolve [] e a guia segue com o que a IA leu.
 */
export async function qrsDoArquivo(buf: Buffer, mime: string): Promise<string[]> {
  try {
    const brutas = mime === 'application/pdf' ? jpegsDoPdf(buf) : [buf];
    const imgs: Array<{ buf: Buffer; w: number; h: number }> = [];
    for (const b of brutas.slice(0, 40)) {
      try {
        const m = await sharp(b).metadata();
        if (m.width && m.height) imgs.push({ buf: b, w: m.width, h: m.height });
      } catch {
        // imagem que o sharp não abre: ignora
      }
    }
    const achados = new Set<string>();
    for (const im of imgs) {
      // QR é mais ou menos quadrado e não é minúsculo
      if (Math.min(im.w, im.h) < 60) continue;
      for (const t of await lerPng(await sozinha(im.buf))) achados.add(t);
    }
    if (achados.size === 0) {
      for (let i = 0; i < imgs.length - 1; i++) {
        for (const n of [2, 3]) {
          const grupo = imgs.slice(i, i + n);
          if (grupo.length < n || grupo.some((g) => g.w !== grupo[0]!.w)) break;
          const h = grupo.reduce((s, g) => s + g.h, 0);
          if (h < grupo[0]!.w * 0.8 || h > grupo[0]!.w * 1.25) continue;
          for (const t of await lerPng(await empilhadas(grupo))) achados.add(t);
        }
      }
    }
    return [...achados];
  } catch (e) {
    console.error('[impostos] leitura do QR falhou:', (e as Error).message);
    return [];
  }
}
