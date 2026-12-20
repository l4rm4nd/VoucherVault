const redeemCodeField = document.getElementById('redeem_code');
const redeemTypeField = document.getElementById('code_type');
const startScannerButton = document.getElementById('startScanner');
const scanFromFileButton = document.getElementById('scanFromFile');
const fileInput = document.getElementById('fileInput');
const fileIcon = document.getElementById('fileIcon');
const qrScannerSection = document.getElementById('qrScannerSection');
const video = document.getElementById('video');
const sourceSelect = document.getElementById('sourceSelect');
const cameraIcon = document.getElementById('cameraIcon');
const loadingMessage = document.getElementById('loadingMessage');
const outputMessage = document.getElementById('outputMessage');
const cropSection = document.getElementById('cropSection');
const cropCanvas = document.getElementById('cropCanvas');
const scanCroppedBtn = document.getElementById('scanCroppedBtn');
const cancelCropBtn = document.getElementById('cancelCropBtn');
const resetSelectionBtn = document.getElementById('resetSelectionBtn');
const cropPreviewSection = document.getElementById('cropPreviewSection');
const cropPreviewCanvas = document.getElementById('cropPreviewCanvas');

// ---------------------------------------------------------------------------
// Decoder setup
// ---------------------------------------------------------------------------

// Delay between live decode attempts (ms). Keeps CPU/battery usage sane on phones.
const LIVE_SCAN_INTERVAL_MS = 150;
// Remember the camera the user picked manually (per browser/device).
const CAMERA_STORAGE_KEY = 'vouchervault.scanner.deviceId';

function createZXingReader(tryHarder) {
    const hints = new Map();
    if (tryHarder) {
        hints.set(ZXing.DecodeHintType.TRY_HARDER, true);
    }
    // Hints must be passed to the constructor; assigning reader.hints later has no effect
    const reader = new ZXing.BrowserMultiFormatReader(hints, 500);
    reader.timeBetweenDecodingAttempts = LIVE_SCAN_INTERVAL_MS;
    return reader;
}

const codeReader = createZXingReader(false);
let isDecoding = false;

// Live camera state
let videoStream = null;
let nativeScanTimer = null;
let scanSession = 0;          // incremented on every start/stop to discard stale async results
let devicesPopulated = false;

// Crop canvas state
let currentImage = null;
let cropStartX = 0;
let cropStartY = 0;
let cropEndX = 0;
let cropEndY = 0;
let isDrawing = false;

loadingMessage.style.display = 'none';
outputMessage.style.display = 'none';

// ZXing BarcodeFormat enum order (index == numeric result.format)
const barcodeFormats = [
    "AZTEC",
    "CODABAR",
    "CODE_39",
    "CODE_93",
    "CODE_128",
    "DATA_MATRIX",
    "EAN_8",
    "EAN_13",
    "ITF",
    "MAXICODE",
    "PDF_417",
    "QR_CODE",
    "RSS_14",
    "RSS_EXPANDED",
    "UPC_A",
    "UPC_E",
    "UPC_EAN_EXTENSION"
];

// ZXing format name -> VoucherVault code_type
const barcodeFormatMap = {
    "AZTEC": "azteccode",
    "CODABAR": "code39",
    "CODE_39": "code39",
    "CODE_93": "code39",
    "CODE_128": "code128",
    "DATA_MATRIX": "datamatrix",
    "EAN_8": "ean8",
    "EAN_13": "ean13",
    "ITF": "interleaved2of5",
    "MAXICODE": "datamatrix",
    "PDF_417": "pdf417",
    "QR_CODE": "qrcode",
    "RSS_14": "ean13",
    "RSS_EXPANDED": "ean13",
    "UPC_A": "upca",
    "UPC_E": "upce",
    "UPC_EAN_EXTENSION": "ean13"
};

// Native BarcodeDetector format name -> VoucherVault code_type
const nativeFormatMap = {
    "aztec": "azteccode",
    "codabar": "code39",
    "code_39": "code39",
    "code_93": "code39",
    "code_128": "code128",
    "data_matrix": "datamatrix",
    "ean_8": "ean8",
    "ean_13": "ean13",
    "itf": "interleaved2of5",
    "pdf417": "pdf417",
    "qr_code": "qrcode",
    "upc_a": "upca",
    "upc_e": "upce"
};

function getCodeTypeFromZXingResult(result) {
    if (!result || result.format === undefined || result.format === null) return null;
    const name = typeof result.format === 'number' ? barcodeFormats[result.format] : String(result.format);
    return barcodeFormatMap[name] || null;
}

function applyScanResult(text, codeType) {
    redeemCodeField.value = text;
    if (codeType && redeemTypeField.querySelector(`option[value="${codeType}"]`)) {
        redeemTypeField.value = codeType;
    }
    redeemCodeField.focus();
}

// Lazily created native detector (Chrome/Edge on Android, Safari 17+ with flag, etc.).
// Resolves to null when unsupported so callers fall back to ZXing.
let nativeDetectorPromise = null;
function getNativeDetector() {
    if (!nativeDetectorPromise) {
        nativeDetectorPromise = (async () => {
            if (!('BarcodeDetector' in window)) return null;
            try {
                const supported = await window.BarcodeDetector.getSupportedFormats();
                const formats = supported.filter(f => f in nativeFormatMap);
                // Some desktop builds expose the API but support no formats at all
                if (formats.length === 0) return null;
                return new window.BarcodeDetector({ formats });
            } catch (e) {
                console.warn('BarcodeDetector unavailable, falling back to ZXing:', e);
                return null;
            }
        })();
    }
    return nativeDetectorPromise;
}

// ---------------------------------------------------------------------------
// Camera selection
// ---------------------------------------------------------------------------

const FRONT_LABEL_RE = /\b(front|user|facetime|selfie)\b|facing front/i;
const BACK_LABEL_RE = /\b(back|rear|environment|world)\b|facing back/i;
// Lenses that usually cannot focus on a card held close to the phone
const POOR_LENS_RE = /ultra|tele|zoom|depth|macro|infrared|\bir\b|wide.?angle/i;
// iOS virtual multi-lens devices ("Back Dual Wide Camera", "Back Triple Camera"): prefer the plain main lens
const VIRTUAL_LENS_RE = /dual|triple/i;

function scoreCamera(device) {
    const label = device.label || '';
    let score = 0;
    if (BACK_LABEL_RE.test(label)) score += 100;
    if (FRONT_LABEL_RE.test(label)) score -= 100;
    if (POOR_LENS_RE.test(label)) score -= 30;
    if (VIRTUAL_LENS_RE.test(label)) score -= 10;
    // Android labels look like "camera2 0, facing back": the lowest id is the main sensor
    const m = label.match(/camera2?\s*(\d+)/i);
    if (m) score -= parseInt(m[1], 10);
    return score;
}

function pickBestCamera(devices) {
    if (devices.length === 0) return null;
    return devices
        .map((d, index) => ({ d, index, score: scoreCamera(d) }))
        // Stable sort: equal scores keep enumeration order
        .sort((a, b) => b.score - a.score || a.index - b.index)[0].d;
}

function buildVideoConstraints(deviceId) {
    const video = {
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        // Hint only; browsers that don't know focusMode ignore advanced constraints
        advanced: [{ focusMode: 'continuous' }]
    };
    if (deviceId) {
        video.deviceId = { exact: deviceId };
    } else {
        video.facingMode = { ideal: 'environment' };
    }
    return { audio: false, video };
}

async function openCamera(deviceId) {
    try {
        return await navigator.mediaDevices.getUserMedia(buildVideoConstraints(deviceId));
    } catch (error) {
        // Over-constrained (old iOS/Firefox) or the remembered camera is gone: retry minimal
        if (error && (error.name === 'OverconstrainedError' || error.name === 'NotReadableError' ||
                      error.name === 'NotFoundError' || error.name === 'TypeError')) {
            console.warn('Camera constraints rejected, retrying with minimal constraints:', error);
            const fallback = deviceId
                ? { audio: false, video: { deviceId: { exact: deviceId } } }
                : { audio: false, video: { facingMode: 'environment' } };
            try {
                return await navigator.mediaDevices.getUserMedia(fallback);
            } catch (e) {
                if (deviceId) throw e;
                return await navigator.mediaDevices.getUserMedia({ audio: false, video: true });
            }
        }
        throw error;
    }
}

async function tuneTrack(track) {
    // Ask for continuous autofocus explicitly where the capability is exposed (Chrome on Android)
    if (!track || typeof track.getCapabilities !== 'function') return;
    try {
        const caps = track.getCapabilities();
        const advanced = {};
        if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
            advanced.focusMode = 'continuous';
        }
        if (Array.isArray(caps.exposureMode) && caps.exposureMode.includes('continuous')) {
            advanced.exposureMode = 'continuous';
        }
        if (Object.keys(advanced).length > 0) {
            await track.applyConstraints({ advanced: [advanced] });
        }
    } catch (e) {
        console.debug('Could not apply focus constraints:', e);
    }
}

function populateVideoSources(videoInputDevices, activeDeviceId) {
    if (!sourceSelect) return;
    sourceSelect.innerHTML = '';
    videoInputDevices.forEach((device, index) => {
        const option = document.createElement('option');
        option.value = device.deviceId;
        option.text = device.label || `Camera ${index + 1}`;
        sourceSelect.appendChild(option);
    });
    if (activeDeviceId && videoInputDevices.some(d => d.deviceId === activeDeviceId)) {
        sourceSelect.value = activeDeviceId;
    }
    devicesPopulated = true;
}

async function listCameras() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter(d => d.kind === 'videoinput' && d.deviceId);
}

function showError(message) {
    outputMessage.textContent = message;
    outputMessage.style.display = 'block';
}

// ---------------------------------------------------------------------------
// Live scanning
// ---------------------------------------------------------------------------

function stopDecoding() {
    scanSession++;
    if (nativeScanTimer) {
        clearTimeout(nativeScanTimer);
        nativeScanTimer = null;
    }
    // reset() also stops the stream ZXing attached (if any) and detaches the video
    codeReader.reset();
    if (videoStream) {
        videoStream.getTracks().forEach(track => track.stop());
        videoStream = null;
    }
    if (video) {
        video.srcObject = null;
    }
}

async function attachStream(stream) {
    video.setAttribute('playsinline', 'true'); // required on iOS, otherwise fullscreen/black
    video.setAttribute('autoplay', 'true');
    video.muted = true;
    video.srcObject = stream;
    if (video.readyState < 1) {
        await new Promise(resolve => video.addEventListener('loadedmetadata', resolve, { once: true }));
    }
    try {
        await video.play();
    } catch (e) {
        console.debug('video.play() rejected:', e);
    }
}

function onLiveResult(session, text, codeType) {
    if (session !== scanSession) return;
    applyScanResult(text, codeType);
    stopStream();
}

async function runNativeLoop(detector, session) {
    let failures = 0;
    const tick = async () => {
        if (session !== scanSession) return;
        if (video.readyState >= 2 && video.videoWidth > 0) {
            try {
                const codes = await detector.detect(video);
                failures = 0;
                if (session !== scanSession) return;
                const code = codes.find(c => c.rawValue);
                if (code) {
                    onLiveResult(session, code.rawValue, nativeFormatMap[code.format]);
                    return;
                }
            } catch (e) {
                // Persistent native failures: hand over to ZXing on the same stream
                if (++failures >= 5) {
                    console.warn('BarcodeDetector keeps failing, switching to ZXing:', e);
                    runZXingLoop(session);
                    return;
                }
            }
        }
        nativeScanTimer = setTimeout(tick, LIVE_SCAN_INTERVAL_MS);
    };
    tick();
}

function runZXingLoop(session) {
    if (session !== scanSession) return;
    // decodeFromStream() re-attaches our stream to the video element and decodes it
    // continuously; codeReader.reset() in stopDecoding() ends that loop.
    const stream = videoStream;
    codeReader.decodeFromStream(stream, video, (result, err) => {
        if (session !== scanSession) return;
        if (result) {
            onLiveResult(session, result.getText ? result.getText() : result.text, getCodeTypeFromZXingResult(result));
            return;
        }
        if (err && !(err instanceof ZXing.NotFoundException) &&
            !(err instanceof ZXing.ChecksumException) && !(err instanceof ZXing.FormatException)) {
            console.error(err);
        }
    }).catch(err => {
        if (session !== scanSession) return;
        console.error('ZXing failed to start:', err);
        showError(String(err && err.message ? err.message : err));
    });
}

// fallback: on failure of a specific camera, retry with the browser's default back camera
// autoSwitch: may replace the browser's default pick with a better-ranked back camera
// Both are only ever turned off on retries, so the recursion always terminates.
async function startScanning(deviceId, { fallback = true, autoSwitch = true } = {}) {
    stopDecoding();
    const session = scanSession;
    outputMessage.style.display = 'none';
    cameraIcon?.classList.add("breathe-red");

    let stream;
    try {
        stream = await openCamera(deviceId);
    } catch (error) {
        if (session !== scanSession) return;
        console.error("Camera access failed:", error);
        if (deviceId && fallback && error && error.name !== 'NotAllowedError') {
            // A remembered/selected camera may no longer exist: forget it, use the default back camera
            try { localStorage.removeItem(CAMERA_STORAGE_KEY); } catch (e) { /* ignore */ }
            return startScanning(null, { fallback: false, autoSwitch });
        }
        cameraIcon?.classList.remove("breathe-red");
        showError("Access denied or error occurred: " + error.message);
        return;
    }
    if (session !== scanSession) {
        stream.getTracks().forEach(t => t.stop());
        return;
    }
    videoStream = stream;

    const track = stream.getVideoTracks()[0];
    const settings = track && track.getSettings ? track.getSettings() : {};

    // Labels are only available after permission was granted, so enumerate now
    if (!devicesPopulated || !deviceId) {
        try {
            const cameras = await listCameras();
            if (session !== scanSession) return;
            populateVideoSources(cameras, settings.deviceId);

            // No explicit choice: if the browser handed us a front/secondary lens
            // although a better back camera exists, switch to it once.
            if (!deviceId && autoSwitch && cameras.length > 1) {
                const best = pickBestCamera(cameras);
                const current = cameras.find(c => c.deviceId === settings.deviceId);
                const gotFront = settings.facingMode === 'user' || (current && FRONT_LABEL_RE.test(current.label));
                if (best && settings.deviceId && best.deviceId !== settings.deviceId &&
                    (gotFront || scoreCamera(best) > scoreCamera(current || {}))) {
                    return startScanning(best.deviceId, { fallback, autoSwitch: false });
                }
            }
        } catch (error) {
            console.error('Error listing devices:', error);
        }
    } else if (sourceSelect && settings.deviceId) {
        sourceSelect.value = settings.deviceId;
    }

    await tuneTrack(track);
    if (session !== scanSession) return;

    await attachStream(stream);
    if (session !== scanSession) return;

    const detector = await getNativeDetector();
    if (session !== scanSession) return;
    if (detector) {
        runNativeLoop(detector, session);
    } else {
        runZXingLoop(session);
    }
}

function getPreferredDeviceId() {
    try {
        return localStorage.getItem(CAMERA_STORAGE_KEY) || null;
    } catch (e) {
        return null;
    }
}

if (sourceSelect) {
    sourceSelect.addEventListener('change', () => {
        const deviceId = sourceSelect.value;
        try { localStorage.setItem(CAMERA_STORAGE_KEY, deviceId); } catch (e) { /* ignore */ }
        startScanning(deviceId);
    });
}

function stopStream() {
    stopDecoding();
    if (qrScannerSection) qrScannerSection.style.display = "none";
    cameraIcon?.classList.remove("breathe-red");
}

// Release the camera when the page is hidden (tab switch, app backgrounded)
document.addEventListener('visibilitychange', () => {
    if (document.hidden && (videoStream || nativeScanTimer)) {
        stopStream();
    }
});

if (startScannerButton) {
    startScannerButton.addEventListener("click", function () {
        if (!window.isSecureContext && !(location.hostname === '127.0.0.1' || location.hostname === 'localhost')) {
            alert("QR/EAN13 code scanning requires a secure context (HTTPS) or localhost.");
            return;
        }
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            alert("Camera access is not supported by this browser.");
            return;
        }
        if (qrScannerSection.style.display === "none" || qrScannerSection.style.display === "") {
            qrScannerSection.style.display = "block";
            window.scrollTo({ top: 0, behavior: 'smooth' });
            startScanning(getPreferredDeviceId());
        } else {
            stopStream();
        }
    });
}

// Decode a still image: native detector first, then ZXing (TRY_HARDER) twice
async function decodeImage(img) {
    const detector = await getNativeDetector();
    if (detector) {
        try {
            const codes = await detector.detect(img);
            const code = codes.find(c => c.rawValue);
            if (code) return { text: code.rawValue, codeType: nativeFormatMap[code.format] || null };
        } catch (e) {
            console.debug('BarcodeDetector failed on image, trying ZXing:', e);
        }
    }

    let lastError = null;
    // Scan twice - ZXing occasionally needs a warmup
    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            const result = await createZXingReader(true).decodeFromImageElement(img);
            return { text: result.getText ? result.getText() : result.text, codeType: getCodeTypeFromZXingResult(result) };
        } catch (error) {
            lastError = error;
            if (attempt < 2) {
                await new Promise(resolve => setTimeout(resolve, 100));
            }
        }
    }
    throw lastError || new Error("Failed to detect barcode after 2 attempts");
}

// File upload scanning - direct decoding with automatic retry
if (scanFromFileButton && fileInput) {
    scanFromFileButton.addEventListener("click", function () {
        fileInput.click();
    });

    fileInput.addEventListener("change", async function (event) {
        const file = event.target.files?.[0];
        if (!file) return;
        
        if (isDecoding) {
            return;
        }

        isDecoding = true;
        fileIcon?.classList.add("breathe-red");
        outputMessage.textContent = "Scanning image...";
        outputMessage.style.display = 'block';

        let img = null; // Declare img outside try block so it's accessible in catch

        try {
            // Stop any camera scanning
            if (videoStream || nativeScanTimer) stopStream();

            // Load image
            const dataUrl = await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = (e) => resolve(e.target.result);
                reader.onerror = (e) => reject(e);
                reader.readAsDataURL(file);
            });

            img = new Image();
            await new Promise((resolve, reject) => {
                img.onload = resolve;
                img.onerror = reject;
                img.src = dataUrl;
            });

            // Wait for image to be fully decoded
            if (img.decode) {
                await img.decode();
            }

            const result = await decodeImage(img);
            applyScanResult(result.text, result.codeType);
            fileIcon?.classList.remove("breathe-red");
            outputMessage.textContent = "Code successfully scanned!";
            setTimeout(() => {
                outputMessage.style.display = 'none';
            }, 3000);

        } catch (error) {
            console.error("Scanning error:", error);
            fileIcon?.classList.remove("breathe-red");
            
            // Show crop interface for manual selection if image was loaded
            if (img && img.complete) {
                outputMessage.textContent = "Could not detect barcode. Opening crop tool...";
                outputMessage.style.display = 'block';
                
                setTimeout(() => {
                    showCropInterface(img);
                }, 1000);
            } else {
                outputMessage.textContent = "Could not load image. Please try again.";
                setTimeout(() => {
                    outputMessage.style.display = 'none';
                }, 5000);
            }
        } finally {
            isDecoding = false;
            fileInput.value = '';
        }
    });
}

// Canvas crop functionality
function showCropInterface(img) {
    if (!cropSection || !cropCanvas) return;
    
    currentImage = img;
    cropSection.style.display = 'block';
    outputMessage.style.display = 'none';
    
    // Set canvas size - maintain reasonable size for easy cropping on mobile
    // Fixed max height to prevent large images from occupying whole screen
    const minDisplayWidth = 600; // Minimum width for easy cropping
    const maxDisplayWidth = 1200; // Only scale down if larger than this
    const maxDisplayHeight = 500; // Fixed max height for canvas
    
    let displayWidth = img.width;
    if (img.width > maxDisplayWidth) {
        displayWidth = maxDisplayWidth;
    } else if (img.width < minDisplayWidth) {
        displayWidth = minDisplayWidth;
    }
    
    let scale = displayWidth / img.width;
    let displayHeight = img.height * scale;
    
    // If height exceeds max, scale down further based on height
    if (displayHeight > maxDisplayHeight) {
        scale = maxDisplayHeight / img.height;
        displayWidth = img.width * scale;
        displayHeight = maxDisplayHeight;
    }
    
    cropCanvas.width = displayWidth;
    cropCanvas.height = displayHeight;
    cropCanvas.style.maxHeight = maxDisplayHeight + 'px';
    
    // Draw image on canvas
    const ctx = cropCanvas.getContext('2d');
    ctx.drawImage(img, 0, 0, cropCanvas.width, cropCanvas.height);
    
    // Reset crop coordinates
    cropStartX = 0;
    cropStartY = 0;
    cropEndX = 0;
    cropEndY = 0;
    isDrawing = false;
    
    // Scroll to crop section
    cropSection.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function drawCropArea() {
    if (!currentImage || !cropCanvas) return;
    
    const ctx = cropCanvas.getContext('2d');
    const scale = cropCanvas.width / currentImage.width;
    
    // Redraw original image
    ctx.drawImage(currentImage, 0, 0, cropCanvas.width, cropCanvas.height);
    
    // Draw selection rectangle
    if (isDrawing || (cropEndX !== cropStartX && cropEndY !== cropStartY)) {
        ctx.strokeStyle = '#007bff';
        ctx.lineWidth = 2;
        ctx.fillStyle = 'rgba(0, 123, 255, 0.1)';
        
        const x = Math.min(cropStartX, cropEndX);
        const y = Math.min(cropStartY, cropEndY);
        const width = Math.abs(cropEndX - cropStartX);
        const height = Math.abs(cropEndY - cropStartY);
        
        ctx.fillRect(x, y, width, height);
        ctx.strokeRect(x, y, width, height);
    }
}

// Canvas mouse events for crop selection
if (cropCanvas) {
    cropCanvas.addEventListener('mousedown', (e) => {
        const rect = cropCanvas.getBoundingClientRect();
        cropStartX = e.clientX - rect.left;
        cropStartY = e.clientY - rect.top;
        isDrawing = true;
    });
    
    cropCanvas.addEventListener('mousemove', (e) => {
        if (!isDrawing) return;
        const rect = cropCanvas.getBoundingClientRect();
        cropEndX = e.clientX - rect.left;
        cropEndY = e.clientY - rect.top;
        drawCropArea();
    });
    
    cropCanvas.addEventListener('mouseup', () => {
        isDrawing = false;
        drawCropArea();
    });
    
    // Touch events for mobile
    cropCanvas.addEventListener('touchstart', (e) => {
        e.preventDefault();
        const rect = cropCanvas.getBoundingClientRect();
        const touch = e.touches[0];
        cropStartX = touch.clientX - rect.left;
        cropStartY = touch.clientY - rect.top;
        isDrawing = true;
    });
    
    cropCanvas.addEventListener('touchmove', (e) => {
        e.preventDefault();
        if (!isDrawing) return;
        const rect = cropCanvas.getBoundingClientRect();
        const touch = e.touches[0];
        cropEndX = touch.clientX - rect.left;
        cropEndY = touch.clientY - rect.top;
        drawCropArea();
    });
    
    cropCanvas.addEventListener('touchend', (e) => {
        e.preventDefault();
        isDrawing = false;
        drawCropArea();
    });
}

// Scan cropped area button
if (scanCroppedBtn) {
    scanCroppedBtn.addEventListener('click', async () => {
        if (!currentImage || !cropCanvas) return;
        
        // Validate selection
        const width = Math.abs(cropEndX - cropStartX);
        const height = Math.abs(cropEndY - cropStartY);
        
        if (width < 20 || height < 20) {
            outputMessage.textContent = "Please select a larger area";
            outputMessage.style.display = 'block';
            setTimeout(() => {
                outputMessage.style.display = 'none';
            }, 3000);
            return;
        }
        
        scanCroppedBtn.disabled = true;
        outputMessage.textContent = "Scanning selected area...";
        outputMessage.style.display = 'block';
        
        try {
            // Calculate crop coordinates relative to original image (no padding)
            const scale = currentImage.width / cropCanvas.width;
            
            const x = Math.min(cropStartX, cropEndX) * scale;
            const y = Math.min(cropStartY, cropEndY) * scale;
            const cropWidth = width * scale;
            const cropHeight = height * scale;
            
            // Create a new canvas with cropped area
            const tempCanvas = document.createElement('canvas');
            tempCanvas.width = cropWidth;
            tempCanvas.height = cropHeight;
            const tempCtx = tempCanvas.getContext('2d');
            
            // Draw cropped portion (exact selection, no padding)
            tempCtx.drawImage(
                currentImage,
                x, y, cropWidth, cropHeight,
                0, 0, cropWidth, cropHeight
            );
            
            // Show preview of what will be scanned
            if (cropPreviewCanvas && cropPreviewSection) {
                cropPreviewCanvas.width = cropWidth;
                cropPreviewCanvas.height = cropHeight;
                const previewCtx = cropPreviewCanvas.getContext('2d');
                previewCtx.drawImage(tempCanvas, 0, 0);
                cropPreviewSection.style.display = 'block';
            }
            
            // Convert to image for scanning
            const croppedDataUrl = tempCanvas.toDataURL('image/png');
            const croppedImg = new Image();
            await new Promise((resolve, reject) => {
                croppedImg.onload = resolve;
                croppedImg.onerror = reject;
                croppedImg.src = croppedDataUrl;
            });
            
            // Wait for image to be fully decoded
            if (croppedImg.decode) {
                await croppedImg.decode();
            }
            
            const result = await decodeImage(croppedImg);
            applyScanResult(result.text, result.codeType);
            
            outputMessage.textContent = "Code successfully scanned!";
            
            // Hide crop section after success
            setTimeout(() => {
                cropSection.style.display = 'none';
                outputMessage.style.display = 'none';
                if (cropPreviewSection) cropPreviewSection.style.display = 'none';
                currentImage = null;
            }, 2000);
            
        } catch (error) {
            console.error("Cropped scan error:", error);
            outputMessage.textContent = "Could not detect barcode in selected area. Try selecting a different area.";
            
            // Don't hide preview on error - let user see what was scanned and try again
            setTimeout(() => {
                outputMessage.style.display = 'none';
            }, 5000);
        } finally {
            scanCroppedBtn.disabled = false;
        }
    });
}

// Cancel crop button
if (cancelCropBtn) {
    cancelCropBtn.addEventListener('click', () => {
        cropSection.style.display = 'none';
        outputMessage.style.display = 'none';
        if (cropPreviewSection) cropPreviewSection.style.display = 'none';
        currentImage = null;
        fileIcon?.classList.remove("breathe-red");
    });
}

// Reset selection button
if (resetSelectionBtn) {
    resetSelectionBtn.addEventListener('click', () => {
        // Reset crop coordinates
        cropStartX = 0;
        cropStartY = 0;
        cropEndX = 0;
        cropEndY = 0;
        isDrawing = false;
        
        // Hide preview
        if (cropPreviewSection) cropPreviewSection.style.display = 'none';
        
        // Redraw original image without selection
        if (currentImage && cropCanvas) {
            const ctx = cropCanvas.getContext('2d');
            ctx.drawImage(currentImage, 0, 0, cropCanvas.width, cropCanvas.height);
        }
    });
}

