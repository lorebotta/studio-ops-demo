const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");

// Keep PDF parsing and JPEG encoding off the HTTP event loop. Each worker owns
// its WASM heap and can be stopped even when a malformed PDF stalls the parser.
async function renderPages(bytes) {
  const { PDFiumLibrary } = require("@hyzyla/pdfium");
  const jpeg = require("jpeg-js");
  const library = await PDFiumLibrary.init();
  let document;
  try {
    document = await library.loadDocument(bytes);
    const pageCount = document.getPageCount();
    const images = [];
    if (!pageCount) throw new Error("PDF senza pagine");
    if (pageCount > 9) throw new Error("Il PDF supera nove pagine. Verifica dello studio richiesta.");
    const pagesPerImage = Math.ceil(pageCount / 3);
    let group = [];
    for (const page of document.pages()) {
      const { originalWidth, originalHeight } = page.getOriginalSize();
      if (!(originalWidth > 0 && originalHeight > 0)) throw new Error("Dimensioni PDF non valide");
      const scale = Math.min(2.5, (pagesPerImage === 1 ? 2100 : 1600) / Math.max(originalWidth, originalHeight));
      group.push(await page.render({ scale, colorSpace: "RGBA", renderFormFields: true }));
      page.close();
      if (group.length === pagesPerImage) {
        images.push(jpeg.encode(stackPages(group), 88).data);
        group = [];
      }
    }
    if (group.length) images.push(jpeg.encode(stackPages(group), 88).data);
    return { images, pageCount };
  } finally {
    document?.destroy();
    library.destroy();
  }
}

function stackPages(pages) {
  if (pages.length === 1) return pages[0];
  const width = Math.max(...pages.map(page => page.width));
  const height = pages.reduce((sum, page) => sum + page.height, 0);
  const data = Buffer.alloc(width * height * 4, 255);
  let top = 0;
  for (const page of pages) {
    const rowBytes = page.width * 4;
    for (let y = 0; y < page.height; y++) {
      data.set(page.data.subarray(y * rowBytes, (y + 1) * rowBytes), (top + y) * width * 4);
    }
    top += page.height;
  }
  return { width, height, data };
}

async function renderHeic(bytes) {
  const photos = await require("heic-decode").all({ buffer: bytes });
  try {
    if (!photos.length || photos.length > 3) throw new Error("Numero di immagini HEIC non supportato.");
    const images = [];
    for (const photo of photos) {
      if (photo.width * photo.height > 50_000_000) throw new Error("Risoluzione della foto non supportata.");
      const bitmap = await photo.decode();
      const scale = Math.min(1, 2300 / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const data = Buffer.alloc(width * height * 4);
      const source = Buffer.from(bitmap.data.buffer, bitmap.data.byteOffset, bitmap.data.byteLength);
      for (let y = 0; y < height; y++) {
        const row = Math.min(bitmap.height - 1, Math.floor(y / scale)) * bitmap.width;
        for (let x = 0; x < width; x++) {
          const pixel = row + Math.min(bitmap.width - 1, Math.floor(x / scale));
          data.writeUInt32LE(source.readUInt32LE(pixel * 4), (y * width + x) * 4);
        }
      }
      images.push(require("jpeg-js").encode({ width, height, data }, 88).data);
    }
    return { images, pageCount: images.length };
  } finally {
    photos.dispose();
  }
}

if (!isMainThread && workerData?.receiptMedia) {
  (workerData.mimeType === "application/pdf" ? renderPages : renderHeic)(workerData.bytes)
    .then(result => parentPort.postMessage(result))
    .catch(err => parentPort.postMessage({ error: err.message || "Elaborazione non riuscita" }));
}

async function runMediaWorker(data, timeout) {
  const worker = new Worker(__filename, { workerData: { receiptMedia: true, ...data } });
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Tempo di elaborazione scaduto")), timeout);
      worker.once("error", reject);
      worker.once("exit", () => reject(new Error("Elaborazione interrotta")));
      worker.once("message", result => result.error ? reject(new Error(result.error)) : resolve(result));
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

let active = 0;
async function renderReceiptMedia(bytes, mimeType) {
  if (active >= 2) throw Object.assign(new Error("Convertitore occupato"), { retryable: true });
  active++;
  try {
    const { images, pageCount } = await runMediaWorker({ bytes, mimeType }, 12000);
    return { pageCount, images: images.map(bytes => ({ mimeType: "image/jpeg", buffer: Buffer.from(bytes) })) };
  } finally {
    active--;
  }
}

module.exports = { renderReceiptMedia };
