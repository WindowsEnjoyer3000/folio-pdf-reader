const assets = new URL('./vendor/ocr/', import.meta.url);

export async function recognizePage(pdfPage, { onProgress, signal } = {}) {
  const abortError = () => signal.reason ?? new DOMException('OCR cancelled', 'AbortError');
  const checkCancelled = () => {
    if (signal?.aborted) throw abortError();
  };

  checkCancelled();
  const base = pdfPage.getViewport({ scale: 1 });
  const scale = Math.min(3, 3000 / Math.max(base.width, base.height),
    Math.sqrt(5000000 / (base.width * base.height)));
  const viewport = pdfPage.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));

  let renderTask;
  let worker;
  let activeJob;
  const abort = () => {
    renderTask?.cancel();
    activeJob?.reject(abortError());
    worker?.terminate();
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    onProgress?.(0);
    checkCancelled();
    renderTask = pdfPage.render({ canvas, canvasContext: canvas.getContext('2d'), viewport });
    await renderTask.promise;
    renderTask = null;
    checkCancelled();
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('Could not render the page for OCR.');
    const png = await blob.arrayBuffer();
    canvas.width = canvas.height = 0;
    checkCancelled();

    // Use the pinned Tesseract.js 6 worker protocol so cancellation can terminate
    // the worker even during initialization, before createWorker would return it.
    worker = new Worker(new URL('worker.min.js', assets));
    worker.onerror = event => activeJob?.reject(new Error(event.message || 'The OCR worker failed.'));
    worker.onmessageerror = () => activeJob?.reject(new Error('Could not read the OCR result.'));
    worker.onmessage = ({ data }) => {
      if (data.jobId !== activeJob?.id) return;
      if (data.status === 'resolve') activeJob.resolve(data.data);
      if (data.status === 'reject') activeJob.reject(new Error(data.data));
      if (data.status === 'progress' && data.action === 'recognize') {
        onProgress?.(0.35 + 0.64 * Math.min(1, Math.max(0, data.data.progress)));
      }
    };
    const run = (action, payload, transfer = []) => {
      checkCancelled();
      return new Promise((resolve, reject) => {
        activeJob = { id: action, resolve, reject };
        worker.postMessage({ action, jobId: action, workerId: 'folio', payload }, transfer);
      });
    };

    onProgress?.(0.1);
    await run('load', { options: { lstmOnly: true, corePath: new URL('tesseract-core-lstm.js', assets).href } });
    onProgress?.(0.2);
    await run('loadLanguage', {
      langs: ['eng'],
      options: { langPath: assets.href, cacheMethod: 'none', gzip: true, lstmOnly: true },
    });
    await run('initialize', { langs: 'eng', oem: 1 });
    onProgress?.(0.35);
    const { text } = await run('recognize', {
      image: new Uint8Array(png),
      options: { tessedit_pageseg_mode: '3', user_defined_dpi: String(Math.round(72 * scale)) },
      output: { text: true },
    }, [png]);
    checkCancelled();
    onProgress?.(1);
    return text.split(/\n(?:[\t ]*\n)+/)
      .map(paragraph => paragraph.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
  } catch (error) {
    checkCancelled();
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
    worker?.terminate();
    canvas.width = canvas.height = 0;
  }
}
