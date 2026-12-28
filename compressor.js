// compressor.js — Движок сжатия данных для соцсети (Без потерь для текста + AVIF/Opus для медиа)

const SocialCompressor = {
  // ==========================================
  // 1. НАШ АЛГОРИТМ БЕЗ ПОТЕРЬ (BWT + MTF + RLE)
  // ==========================================

  // Шаг А: Преобразование Барроуза — Уилера (группирует похожие символы рядом)
  _bwtEncode(inputBytes) {
    const n = inputBytes.length;
    if (n === 0) return { data: new Uint8Array(0), index: 0 };

    // Создаём массив индексов циклических сдвигов и сортируем по контексту
    const indices = new Int32Array(n);
    for (let i = 0; i < n; i++) indices[i] = i;

    indices.sort((a, b) => {
      for (let i = 0; i < n; i++) {
        const byteA = inputBytes[(a + i) % n];
        const byteB = inputBytes[(b + i) % n];
        if (byteA !== byteB) return byteA - byteB;
      }
      return 0;
    });

    const lastColumn = new Uint8Array(n);
    let primaryIndex = 0;

    for (let i = 0; i < n; i++) {
      const idx = indices[i];
      if (idx === 0) primaryIndex = i;
      lastColumn[i] = inputBytes[(idx + n - 1) % n];
    }

    return { data: lastColumn, index: primaryIndex };
  },

  // Обратное BWT (100% точное восстановление исходного порядка байт)
  _bwtDecode(lastColumn, primaryIndex) {
    const n = lastColumn.length;
    if (n === 0) return new Uint8Array(0);

    const counts = new Int32Array(256);
    const ranks = new Int32Array(n);

    for (let i = 0; i < n; i++) {
      const b = lastColumn[i];
      ranks[i] = counts[b];
      counts[b]++;
    }

    const firstOccur = new Int32Array(256);
    let total = 0;
    for (let i = 0; i < 256; i++) {
      firstOccur[i] = total;
      total += counts[i];
    }

    const result = new Uint8Array(n);
    let curr = primaryIndex;
    for (let i = n - 1; i >= 0; i--) {
      const b = lastColumn[curr];
      result[i] = b;
      curr = firstOccur[b] + ranks[curr];
    }

    return result;
  },

  // Шаг Б: Move-To-Front (превращает сгруппированные байты в цепочки нулей)
  _mtfEncode(bytes) {
    const alphabet = new Uint8Array(256);
    for (let i = 0; i < 256; i++) alphabet[i] = i;

    const out = new Uint8Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      let pos = 0;
      while (alphabet[pos] !== b) pos++;
      out[i] = pos;

      // Передвигаем байт в начало списка
      for (let j = pos; j > 0; j--) alphabet[j] = alphabet[j - 1];
      alphabet[0] = b;
    }
    return out;
  },

  _mtfDecode(encoded) {
    const alphabet = new Uint8Array(256);
    for (let i = 0; i < 256; i++) alphabet[i] = i;

    const out = new Uint8Array(encoded.length);
    for (let i = 0; i < encoded.length; i++) {
      const pos = encoded[i];
      const b = alphabet[pos];
      out[i] = b;

      for (let j = pos; j > 0; j--) alphabet[j] = alphabet[j - 1];
      alphabet[0] = b;
    }
    return out;
  },

  // Шаг В: RLE (схлопываем длинные серии одинаковых значений после BWT+MTF)
  _rleEncode(bytes) {
    const out = [];
    let i = 0;
    while (i < bytes.length) {
      let run = 1;
      while (i + run < bytes.length && bytes[i] === bytes[i + run] && run < 255) {
        run++;
      }
      if (run >= 3 || bytes[i] === 0xFF) {
        out.push(0xFF, run, bytes[i]); // Маркер повтора 0xFF + длина + байт
      } else {
        for (let k = 0; k < run; k++) out.push(bytes[i]);
      }
      i += run;
    }
    return new Uint8Array(out);
  },

  _rleDecode(encoded) {
    const out = [];
    let i = 0;
    while (i < encoded.length) {
      if (encoded[i] === 0xFF) {
        const run = encoded[i + 1];
        const val = encoded[i + 2];
        for (let k = 0; k < run; k++) out.push(val);
        i += 3;
      } else {
        out.push(encoded[i]);
        i++;
      }
    }
    return new Uint8Array(out);
  },

  // Главная функция сжатия текста (возвращает компактный Uint8Array и точный вес)
  compressText(text) {
    const encoder = new TextEncoder();
    const rawBytes = encoder.encode(text);

    const bwt = this._bwtEncode(rawBytes);
    const mtf = this._mtfEncode(bwt.data);
    const rle = this._rleEncode(mtf);

    // Записываем 4 байта заголовка (primaryIndex) + сжатые данные
    const finalBuffer = new Uint8Array(4 + rle.length);
    new DataView(finalBuffer.buffer).setUint32(0, bwt.index);
    finalBuffer.set(rle, 4);

    return {
      bytes: finalBuffer,
      originalSize: rawBytes.length,
      compressedSize: finalBuffer.length
    };
  },

  // Главная функция распаковки (100% точный текст)
  decompressText(buffer) {
    const primaryIndex = new DataView(buffer.buffer, buffer.byteOffset, 4).getUint32(0);
    const rleData = buffer.subarray(4);

    const mtf = this._rleDecode(rleData);
    const bwt = this._mtfDecode(mtf);
    const rawBytes = this._bwtDecode(bwt, primaryIndex);

    return new TextDecoder().decode(rawBytes);
  },

  // ==========================================
  // 2. СЖАТИЕ КАРТИНОК В AVIF (с откатом на WebP)
  // ==========================================
  async compressImage(file, maxWidth = 1080, quality = 0.65) {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, maxWidth / bitmap.width);
    const width = Math.round(bitmap.width * scale);
    const height = Math.round(bitmap.height * scale);

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, width, height);

    // Пробуем AVIF, если браузер не поддерживает — берём WebP
    let blob = await new Promise(res => canvas.toBlob(res, 'image/avif', quality));
    if (!blob || blob.type !== 'image/avif') {
      blob = await new Promise(res => canvas.toBlob(res, 'image/webp', quality));
    }
    return blob;
  },

  // ==========================================
  // 3. ЗАПИСЬ И СЖАТИЕ ЗВУКА В OPUS (голосовой режим)
  // ==========================================
  async createVoiceRecorder(onFinish) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,         // Моно для экономии места в 2 раза
        sampleRate: 16000,       // Оптимально для человеческого голоса (обрезка лишних частот)
        echoCancellation: true,
        noiseSuppression: true
      }
    });

    const recorder = new MediaRecorder(stream, {
      mimeType: 'audio/webm;codecs=opus',
      audioBitsPerSecond: 24000  // 24 кбит/с — ~180 КБ за 1 минуту речи
    });

    const chunks = [];
    recorder.ondataavailable = e => chunks.push(e.data);
    recorder.onstop = () => {
      stream.getTracks().forEach(t => t.stop());
      onFinish(new Blob(chunks, { type: 'audio/webm' }));
    };

    return recorder;
  }
};
