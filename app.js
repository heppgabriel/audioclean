// ============================================
// AudioClean — Remove silences & breaths
// 100% client-side, no server needed
// ============================================

const $ = (sel) => document.querySelector(sel);

// Lazy-init AudioContext on first user gesture (avoids browser autoplay block)
let audioCtx = null;
function getAudioCtx() {
    if (!audioCtx) {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (audioCtx.state === 'suspended') {
        audioCtx.resume();
    }
    return audioCtx;
}

// State
let originalBuffer = null;
let processedBuffer = null;
let silenceRegions = [];
let currentSource = null;
let playbackStartTime = 0;
let playbackDuration = 0;
let playheadRAF = null;
let activePlayhead = null;

// DOM Elements
const dropZone = $('#drop-zone');
const fileInput = $('#file-input');
const uploadSection = $('#upload-section');
const editorSection = $('#editor-section');
const fileNameEl = $('#file-name');
const loading = $('#loading');
const loadingText = $('#loading-text');

const thresholdInput = $('#threshold');
const thresholdValue = $('#threshold-value');
const minSilenceInput = $('#min-silence');
const minSilenceValue = $('#min-silence-value');
const paddingInput = $('#padding');
const paddingValue = $('#padding-value');
const modeSelect = $('#mode');

const btnDetect = $('#btn-detect');
const btnProcess = $('#btn-process');
const btnPlayOriginal = $('#btn-play-original');
const btnPlayProcessed = $('#btn-play-processed');
const btnStop = $('#btn-stop');
const btnDownload = $('#btn-download');
const btnRemoveFile = $('#btn-remove-file');

const statsEl = $('#stats');
const playbackEl = $('#playback');
const downloadSection = $('#download-section');
const processedWaveformContainer = $('#processed-waveform-container');
const silenceListSection = $('#silence-list-section');
const silenceList = $('#silence-list');

// ============================================
// File Upload
// ============================================

dropZone.addEventListener('click', () => fileInput.click());
dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('drag-over');
});
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    if (e.dataTransfer.files.length) handleFile(e.dataTransfer.files[0]);
});
fileInput.addEventListener('change', () => {
    if (fileInput.files.length) handleFile(fileInput.files[0]);
});

async function handleFile(file) {
    if (!file.type.startsWith('audio/') && !file.name.match(/\.(mp3|wav|ogg|m4a|aac|flac|wma|webm)$/i)) {
        alert('Por favor, selecione um arquivo de áudio válido.');
        return;
    }

    showLoading('Carregando áudio...');
    fileNameEl.textContent = file.name;

    try {
        const ctx = getAudioCtx();
        const arrayBuffer = await file.arrayBuffer();
        originalBuffer = await ctx.decodeAudioData(arrayBuffer);

        uploadSection.classList.add('hidden');
        editorSection.classList.remove('hidden');

        drawWaveform(originalBuffer, 'waveform-original');
        resetState();
    } catch (err) {
        alert('Erro ao carregar o áudio. Tente outro formato.');
        console.error(err);
    }

    hideLoading();
}

function resetState() {
    processedBuffer = null;
    silenceRegions = [];
    btnProcess.disabled = true;
    statsEl.classList.add('hidden');
    playbackEl.classList.add('hidden');
    downloadSection.classList.add('hidden');
    processedWaveformContainer.classList.add('hidden');
    silenceListSection.classList.add('hidden');
    silenceList.innerHTML = '';
    clearRegions();
    stopPlayback();
}

btnRemoveFile.addEventListener('click', () => {
    stopPlayback();
    originalBuffer = null;
    processedBuffer = null;
    silenceRegions = [];
    fileInput.value = '';
    editorSection.classList.add('hidden');
    uploadSection.classList.remove('hidden');
});

// ============================================
// Waveform Drawing
// ============================================

function drawWaveform(buffer, canvasId) {
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();

    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    ctx.scale(dpr, dpr);

    const width = rect.width;
    const height = rect.height;
    const data = buffer.getChannelData(0);
    const step = Math.ceil(data.length / width);
    const mid = height / 2;

    ctx.clearRect(0, 0, width, height);

    // Center line
    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, mid);
    ctx.lineTo(width, mid);
    ctx.stroke();

    // Waveform bars
    for (let i = 0; i < width; i++) {
        let min = 1.0, max = -1.0;
        const base = i * step;
        for (let j = 0; j < step; j++) {
            const datum = data[base + j] || 0;
            if (datum < min) min = datum;
            if (datum > max) max = datum;
        }

        const y1 = mid + min * mid;
        const y2 = mid + max * mid;
        const gradient = ctx.createLinearGradient(0, y1, 0, y2);
        gradient.addColorStop(0, '#6c5ce7');
        gradient.addColorStop(0.5, '#00cec9');
        gradient.addColorStop(1, '#6c5ce7');

        ctx.strokeStyle = gradient;
        ctx.beginPath();
        ctx.moveTo(i, y1);
        ctx.lineTo(i, y2);
        ctx.stroke();
    }
}

function clearRegions() {
    const container = $('#waveform-regions');
    if (container) container.innerHTML = '';
}

function drawRegions(regions, duration) {
    const container = $('#waveform-regions');
    if (!container) return;
    container.innerHTML = '';

    regions.forEach((r, idx) => {
        const div = document.createElement('div');
        div.className = 'waveform-region';
        div.style.left = (r.start / duration * 100) + '%';
        div.style.width = ((r.end - r.start) / duration * 100) + '%';
        div.title = `Silêncio #${idx + 1}: ${r.start.toFixed(2)}s — ${r.end.toFixed(2)}s`;
        container.appendChild(div);
    });
}

// ============================================
// Silence Detection
// ============================================

function detectSilences(buffer, threshold, minDurationMs, paddingMs) {
    const data = buffer.getChannelData(0);
    const sampleRate = buffer.sampleRate;
    const minSamples = Math.floor(sampleRate * minDurationMs / 1000);
    const paddingSamples = Math.floor(sampleRate * paddingMs / 1000);
    const windowSize = Math.floor(sampleRate * 0.01); // 10ms windows
    const regions = [];
    let silenceStart = -1;

    for (let i = 0; i < data.length; i += windowSize) {
        let sum = 0;
        const end = Math.min(i + windowSize, data.length);
        for (let j = i; j < end; j++) {
            sum += data[j] * data[j];
        }
        const rms = Math.sqrt(sum / (end - i));

        if (rms < threshold) {
            if (silenceStart === -1) silenceStart = i;
        } else {
            if (silenceStart !== -1) {
                const silenceEnd = i;
                if (silenceEnd - silenceStart >= minSamples) {
                    const paddedStart = Math.min(silenceStart + paddingSamples, silenceEnd);
                    const paddedEnd = Math.max(silenceEnd - paddingSamples, paddedStart);
                    if (paddedEnd > paddedStart) {
                        regions.push({
                            start: paddedStart / sampleRate,
                            end: paddedEnd / sampleRate,
                            startSample: paddedStart,
                            endSample: paddedEnd
                        });
                    }
                }
                silenceStart = -1;
            }
        }
    }

    // Silence at the end
    if (silenceStart !== -1) {
        const silenceEnd = data.length;
        if (silenceEnd - silenceStart >= minSamples) {
            const paddedStart = Math.min(silenceStart + paddingSamples, silenceEnd);
            const paddedEnd = Math.max(silenceEnd - paddingSamples, paddedStart);
            if (paddedEnd > paddedStart) {
                regions.push({
                    start: paddedStart / sampleRate,
                    end: paddedEnd / sampleRate,
                    startSample: paddedStart,
                    endSample: paddedEnd
                });
            }
        }
    }

    return regions;
}

// ============================================
// Audio Processing
// ============================================

function processAudio(buffer, regions, mode) {
    const ctx = getAudioCtx();
    const numChannels = buffer.numberOfChannels;
    const sampleRate = buffer.sampleRate;

    if (regions.length === 0) return buffer;

    if (mode === 'remove') {
        let totalRemoved = 0;
        regions.forEach(r => { totalRemoved += r.endSample - r.startSample; });

        const newLength = buffer.length - totalRemoved;
        if (newLength <= 0) return buffer;

        const newBuffer = ctx.createBuffer(numChannels, newLength, sampleRate);

        for (let ch = 0; ch < numChannels; ch++) {
            const oldData = buffer.getChannelData(ch);
            const newData = newBuffer.getChannelData(ch);
            let writePos = 0;
            let readPos = 0;

            for (const region of regions) {
                const copyLength = region.startSample - readPos;
                if (copyLength > 0) {
                    newData.set(oldData.subarray(readPos, region.startSample), writePos);
                    writePos += copyLength;
                }
                readPos = region.endSample;
            }

            if (readPos < oldData.length) {
                newData.set(oldData.subarray(readPos), writePos);
            }
        }

        return newBuffer;

    } else {
        // Shorten mode: keep 100ms of each silence
        const keepSamples = Math.floor(sampleRate * 0.1);
        let totalRemoved = 0;

        regions.forEach(r => {
            const regionLength = r.endSample - r.startSample;
            if (regionLength > keepSamples) {
                totalRemoved += regionLength - keepSamples;
            }
        });

        const newLength = buffer.length - totalRemoved;
        if (newLength <= 0) return buffer;

        const newBuffer = ctx.createBuffer(numChannels, newLength, sampleRate);

        for (let ch = 0; ch < numChannels; ch++) {
            const oldData = buffer.getChannelData(ch);
            const newData = newBuffer.getChannelData(ch);
            let writePos = 0;
            let readPos = 0;

            for (const region of regions) {
                const copyLength = region.startSample - readPos;
                if (copyLength > 0) {
                    newData.set(oldData.subarray(readPos, region.startSample), writePos);
                    writePos += copyLength;
                }

                const regionLength = region.endSample - region.startSample;
                const keep = Math.min(keepSamples, regionLength);
                newData.set(oldData.subarray(region.startSample, region.startSample + keep), writePos);
                writePos += keep;

                readPos = region.endSample;
            }

            if (readPos < oldData.length) {
                newData.set(oldData.subarray(readPos), writePos);
            }
        }

        return newBuffer;
    }
}

// ============================================
// WAV Export
// ============================================

function bufferToWav(buffer) {
    const numChannels = buffer.numberOfChannels;
    const sampleRate = buffer.sampleRate;
    const bitsPerSample = 16;
    const bytesPerSample = bitsPerSample / 8;
    const blockAlign = numChannels * bytesPerSample;
    const dataLength = buffer.length * blockAlign;
    const totalLength = 44 + dataLength;

    const arrayBuffer = new ArrayBuffer(totalLength);
    const view = new DataView(arrayBuffer);

    writeString(view, 0, 'RIFF');
    view.setUint32(4, totalLength - 8, true);
    writeString(view, 8, 'WAVE');
    writeString(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * blockAlign, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitsPerSample, true);
    writeString(view, 36, 'data');
    view.setUint32(40, dataLength, true);

    let offset = 44;
    const channels = [];
    for (let ch = 0; ch < numChannels; ch++) {
        channels.push(buffer.getChannelData(ch));
    }

    for (let i = 0; i < buffer.length; i++) {
        for (let ch = 0; ch < numChannels; ch++) {
            let sample = channels[ch][i];
            sample = Math.max(-1, Math.min(1, sample));
            sample = sample < 0 ? sample * 0x8000 : sample * 0x7FFF;
            view.setInt16(offset, sample, true);
            offset += 2;
        }
    }

    return new Blob([arrayBuffer], { type: 'audio/wav' });
}

function writeString(view, offset, str) {
    for (let i = 0; i < str.length; i++) {
        view.setUint8(offset + i, str.charCodeAt(i));
    }
}

// ============================================
// Playback with Playhead
// ============================================

function playBuffer(buffer, playheadId) {
    stopPlayback();

    const ctx = getAudioCtx();
    currentSource = ctx.createBufferSource();
    currentSource.buffer = buffer;
    currentSource.connect(ctx.destination);

    playbackStartTime = ctx.currentTime;
    playbackDuration = buffer.duration;
    activePlayhead = document.getElementById(playheadId);

    currentSource.start(0);

    if (activePlayhead) {
        activePlayhead.classList.add('active');
        animatePlayhead();
    }

    currentSource.onended = () => {
        currentSource = null;
        stopPlayhead();
    };
}

function playRegion(buffer, startTime, endTime) {
    stopPlayback();

    const ctx = getAudioCtx();
    currentSource = ctx.createBufferSource();
    currentSource.buffer = buffer;
    currentSource.connect(ctx.destination);

    const duration = endTime - startTime;
    currentSource.start(0, startTime, duration);

    // Playhead for region
    playbackStartTime = ctx.currentTime;
    playbackDuration = buffer.duration;
    activePlayhead = document.getElementById('playhead-original');

    if (activePlayhead) {
        activePlayhead.classList.add('active');
        // Set playhead at the region start position and animate to end
        const animateRegion = () => {
            if (!currentSource) return;
            const elapsed = ctx.currentTime - playbackStartTime;
            const currentPos = startTime + elapsed;
            const pct = (currentPos / buffer.duration) * 100;
            activePlayhead.style.left = pct + '%';
            if (elapsed < duration) {
                playheadRAF = requestAnimationFrame(animateRegion);
            }
        };
        animateRegion();
    }

    currentSource.onended = () => {
        currentSource = null;
        stopPlayhead();
        // Remove highlight from silence items
        document.querySelectorAll('.silence-item.playing').forEach(el => el.classList.remove('playing'));
    };
}

function animatePlayhead() {
    if (!currentSource || !activePlayhead) return;

    const ctx = getAudioCtx();
    const elapsed = ctx.currentTime - playbackStartTime;
    const pct = (elapsed / playbackDuration) * 100;
    activePlayhead.style.left = Math.min(pct, 100) + '%';

    if (elapsed < playbackDuration) {
        playheadRAF = requestAnimationFrame(animatePlayhead);
    }
}

function stopPlayhead() {
    if (playheadRAF) {
        cancelAnimationFrame(playheadRAF);
        playheadRAF = null;
    }
    if (activePlayhead) {
        activePlayhead.classList.remove('active');
        activePlayhead.style.left = '0';
        activePlayhead = null;
    }
}

function stopPlayback() {
    if (currentSource) {
        try { currentSource.stop(); } catch (e) {}
        currentSource = null;
    }
    stopPlayhead();
    document.querySelectorAll('.silence-item.playing').forEach(el => el.classList.remove('playing'));
}

// ============================================
// Silence List (Preview)
// ============================================

function buildSilenceList(regions, buffer) {
    silenceList.innerHTML = '';

    if (regions.length === 0) {
        silenceListSection.classList.add('hidden');
        return;
    }

    silenceListSection.classList.remove('hidden');

    regions.forEach((r, idx) => {
        const item = document.createElement('div');
        item.className = 'silence-item';

        const dur = (r.end - r.start);
        // Show some context: 0.3s before and after
        const contextBefore = 0.3;
        const contextAfter = 0.3;
        const previewStart = Math.max(0, r.start - contextBefore);
        const previewEnd = Math.min(buffer.duration, r.end + contextAfter);

        item.innerHTML = `
            <span class="silence-item-number">${idx + 1}</span>
            <span class="silence-item-time">${formatTime(r.start)} — ${formatTime(r.end)}</span>
            <span class="silence-item-duration">${(dur * 1000).toFixed(0)}ms</span>
            <span class="silence-item-play">▶ Ouvir</span>
        `;

        item.addEventListener('click', () => {
            // Highlight this item
            document.querySelectorAll('.silence-item.playing').forEach(el => el.classList.remove('playing'));
            item.classList.add('playing');

            // Play region with context around the silence so user can hear what's being cut
            playRegion(buffer, previewStart, previewEnd);
        });

        silenceList.appendChild(item);
    });
}

function formatTime(seconds) {
    const m = Math.floor(seconds / 60);
    const s = (seconds % 60).toFixed(2);
    return m > 0 ? `${m}:${s.padStart(5, '0')}` : `${s}s`;
}

// ============================================
// UI Controls
// ============================================

thresholdInput.addEventListener('input', () => {
    thresholdValue.textContent = parseFloat(thresholdInput.value).toFixed(3);
});

minSilenceInput.addEventListener('input', () => {
    minSilenceValue.textContent = minSilenceInput.value + 'ms';
});

paddingInput.addEventListener('input', () => {
    paddingValue.textContent = paddingInput.value + 'ms';
});

// --- DETECT ---
btnDetect.addEventListener('click', () => {
    if (!originalBuffer) return;

    showLoading('Detectando silêncios...');

    setTimeout(() => {
        try {
            const threshold = parseFloat(thresholdInput.value);
            const minDuration = parseInt(minSilenceInput.value);
            const padding = parseInt(paddingInput.value);

            silenceRegions = detectSilences(originalBuffer, threshold, minDuration, padding);

            // Draw regions on waveform
            drawRegions(silenceRegions, originalBuffer.duration);

            // Build clickable list
            buildSilenceList(silenceRegions, originalBuffer);

            // Update stats
            const totalRemoved = silenceRegions.reduce((sum, r) => sum + (r.end - r.start), 0);
            $('#stat-silences').textContent = silenceRegions.length;
            $('#stat-removed').textContent = totalRemoved.toFixed(1) + 's';
            $('#stat-original').textContent = originalBuffer.duration.toFixed(1) + 's';
            $('#stat-final').textContent = (originalBuffer.duration - totalRemoved).toFixed(1) + 's';

            statsEl.classList.remove('hidden');
            btnProcess.disabled = silenceRegions.length === 0;

            // Reset processed state
            processedBuffer = null;
            playbackEl.classList.add('hidden');
            downloadSection.classList.add('hidden');
            processedWaveformContainer.classList.add('hidden');
        } catch (err) {
            console.error('Erro na detecção:', err);
            alert('Erro ao detectar silêncios. Tente novamente.');
        }

        hideLoading();
    }, 50);
});

// --- PROCESS ---
btnProcess.addEventListener('click', () => {
    if (!originalBuffer || silenceRegions.length === 0) {
        console.log('Process blocked: buffer=', !!originalBuffer, 'regions=', silenceRegions.length);
        return;
    }

    showLoading('Processando áudio...');

    setTimeout(() => {
        try {
            const mode = modeSelect.value;
            processedBuffer = processAudio(originalBuffer, silenceRegions, mode);

            if (!processedBuffer || processedBuffer.length === 0) {
                alert('Erro: o áudio processado ficou vazio. Tente ajustar a sensibilidade.');
                hideLoading();
                return;
            }

            // Update stats
            const actualRemoved = originalBuffer.duration - processedBuffer.duration;
            $('#stat-removed').textContent = actualRemoved.toFixed(1) + 's';
            $('#stat-final').textContent = processedBuffer.duration.toFixed(1) + 's';

            // Show processed waveform
            processedWaveformContainer.classList.remove('hidden');

            // Small delay so the container is visible before drawing
            requestAnimationFrame(() => {
                drawWaveform(processedBuffer, 'waveform-processed');
            });

            playbackEl.classList.remove('hidden');
            downloadSection.classList.remove('hidden');
        } catch (err) {
            console.error('Erro no processamento:', err);
            alert('Erro ao processar o áudio. Verifique o console para detalhes.');
        }

        hideLoading();
    }, 100);
});

// --- PLAYBACK ---
btnPlayOriginal.addEventListener('click', () => {
    if (!originalBuffer) return;
    playBuffer(originalBuffer, 'playhead-original');
});

btnPlayProcessed.addEventListener('click', () => {
    if (!processedBuffer) return;
    playBuffer(processedBuffer, 'playhead-processed');
});

btnStop.addEventListener('click', () => {
    stopPlayback();
});

// --- DOWNLOAD ---
btnDownload.addEventListener('click', () => {
    if (!processedBuffer) return;

    showLoading('Gerando arquivo WAV...');

    setTimeout(() => {
        try {
            const blob = bufferToWav(processedBuffer);
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;

            const originalName = fileNameEl.textContent.replace(/\.[^.]+$/, '');
            a.download = originalName + '_limpo.wav';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);

            URL.revokeObjectURL(url);
        } catch (err) {
            console.error('Erro ao gerar WAV:', err);
            alert('Erro ao gerar o arquivo. Tente novamente.');
        }

        hideLoading();
    }, 100);
});

// ============================================
// Loading
// ============================================

function showLoading(text) {
    loadingText.textContent = text;
    loading.classList.remove('hidden');
}

function hideLoading() {
    loading.classList.add('hidden');
}

// ============================================
// Window resize — redraw waveforms
// ============================================

let resizeTimer;
window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
        if (originalBuffer) {
            drawWaveform(originalBuffer, 'waveform-original');
            if (silenceRegions.length) {
                drawRegions(silenceRegions, originalBuffer.duration);
            }
        }
        if (processedBuffer) {
            drawWaveform(processedBuffer, 'waveform-processed');
        }
    }, 250);
});
