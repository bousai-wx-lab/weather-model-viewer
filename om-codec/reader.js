// Open-Meteo file-reader 0.0.21, GPL-2.0-only. See COPYING.txt.
// Modified to keep the decoder core and load the sibling WASM module.
var CompressionType;
(function (CompressionType) {
    /// Lossy compression using 2D delta coding and scale-factor.
    /// Only supports float and scales to 16-bit signed integer.
    CompressionType[CompressionType["PforDelta2dInt16"] = 0] = "PforDelta2dInt16";
    /// Lossless float/double compression using 2D xor coding.
    CompressionType[CompressionType["FpxXor2d"] = 1] = "FpxXor2d";
    /// PFor integer compression.
    /// f32 values are scaled to u32, f64 are scaled to u64.
    CompressionType[CompressionType["PforDelta2d"] = 2] = "PforDelta2d";
    /// Similar to `PforDelta2dInt16` but applies `log10(1+x)` before.
    CompressionType[CompressionType["PforDelta2dInt16Logarithmic"] = 3] = "PforDelta2dInt16Logarithmic";
    CompressionType[CompressionType["None"] = 4] = "None";
})(CompressionType || (CompressionType = {}));
var OmDataType;
(function (OmDataType) {
    OmDataType[OmDataType["None"] = 0] = "None";
    OmDataType[OmDataType["Int8"] = 1] = "Int8";
    OmDataType[OmDataType["Uint8"] = 2] = "Uint8";
    OmDataType[OmDataType["Int16"] = 3] = "Int16";
    OmDataType[OmDataType["Uint16"] = 4] = "Uint16";
    OmDataType[OmDataType["Int32"] = 5] = "Int32";
    OmDataType[OmDataType["Uint32"] = 6] = "Uint32";
    OmDataType[OmDataType["Int64"] = 7] = "Int64";
    OmDataType[OmDataType["Uint64"] = 8] = "Uint64";
    OmDataType[OmDataType["Float"] = 9] = "Float";
    OmDataType[OmDataType["Double"] = 10] = "Double";
    OmDataType[OmDataType["String"] = 11] = "String";
    OmDataType[OmDataType["Int8Array"] = 12] = "Int8Array";
    OmDataType[OmDataType["Uint8Array"] = 13] = "Uint8Array";
    OmDataType[OmDataType["Int16Array"] = 14] = "Int16Array";
    OmDataType[OmDataType["Uint16Array"] = 15] = "Uint16Array";
    OmDataType[OmDataType["Int32Array"] = 16] = "Int32Array";
    OmDataType[OmDataType["Uint32Array"] = 17] = "Uint32Array";
    OmDataType[OmDataType["Int64Array"] = 18] = "Int64Array";
    OmDataType[OmDataType["Uint64Array"] = 19] = "Uint64Array";
    OmDataType[OmDataType["FloatArray"] = 20] = "FloatArray";
    OmDataType[OmDataType["DoubleArray"] = 21] = "DoubleArray";
    OmDataType[OmDataType["StringArray"] = 22] = "StringArray";
})(OmDataType || (OmDataType = {}));

/**
 * Throws the signal's abort reason if the signal has been aborted.
 * Uses the standard DOMException with name "AbortError" as fallback.
 */
function throwIfAborted(signal) {
    if (signal?.throwIfAborted) {
        signal.throwIfAborted();
    }
    else if (signal?.aborted) {
        throw signal.reason ?? new DOMException("The operation was aborted", "AbortError");
    }
}
/**
 * FNV-1a 64-bit hash implementation
 */
function fnv1aHash64(str) {
    const FNV_OFFSET_BASIS = 0xcbf29ce484222325n;
    const FNV_PRIME = 0x100000001b3n;
    let hash = FNV_OFFSET_BASIS;
    const bytes = new TextEncoder().encode(str);
    for (const byte of bytes) {
        hash ^= BigInt(byte);
        hash = (hash * FNV_PRIME) & 0xffffffffffffffffn;
    }
    return hash;
}
/**
 * Fetch with exponential backoff retry on server-side errors (HTTP 5xx) and per-attempt timeout.
 */
async function fetchRetry(input, init, timeoutMs = 5000, retries = 3, signal) {
    let lastError;
    function withTimeout(promise, ms) {
        return Promise.race([
            promise,
            new Promise((_, reject) => setTimeout(() => reject(new Error(`Timeout after ${ms}ms`)), ms)),
        ]);
    }
    for (let attempt = 0; attempt < retries; attempt++) {
        throwIfAborted(signal);
        try {
            const mergedInit = { ...init };
            if (signal) {
                mergedInit.signal = signal;
            }
            const response = await withTimeout(fetch(input, mergedInit), timeoutMs);
            if (response.status >= 500 && response.status < 600) {
                throw new Error(`Server error: ${response.status}`);
            }
            return response;
        }
        catch (error) {
            // If the signal was aborted, re-throw immediately without retrying
            throwIfAborted(signal);
            lastError = error instanceof Error ? error : new Error(String(error));
            if (attempt < retries - 1) {
                const delay = Math.min(500 * Math.pow(2, attempt), 5000);
                //console.debug(`Attempt ${attempt + 1} failed, retrying in ${delay}ms: ${lastError.message}`);
                await new Promise((resolve) => setTimeout(resolve, delay));
            }
        }
    }
    throw lastError;
}
/**
 * Runs `tasks` with at most `limit` of them in flight, in order.
 *
 * `limit` workers pull from a shared queue rather than running fixed batches:
 * the signal is checked before every task, so an abort stops dispatching at
 * once instead of at the next batch boundary (which, with the default limit,
 * meant up to ten more requests were sent for a read nobody waits for). It
 * also keeps every slot busy when one task is slower than its neighbours.
 */
async function runLimited(tasks, limit, signal) {
    const results = new Array(tasks.length);
    let next = 0;
    let stopped = false;
    const worker = async () => {
        while (!stopped) {
            throwIfAborted(signal);
            const index = next++;
            if (index >= tasks.length)
                return;
            results[index] = await tasks[index]();
        }
    };
    const workers = [];
    for (let i = 0; i < Math.min(limit, tasks.length); i++) {
        workers.push(worker());
    }
    try {
        await Promise.all(workers);
    }
    finally {
        // Every worker has to come to a stop before this returns, or a failed run
        // would leave tasks dispatching behind it
        stopped = true;
        await Promise.allSettled(workers);
    }
    return results;
}

// Constants mapping
const DATA_TYPES = {
    DATA_TYPE_NONE: 0,
    DATA_TYPE_INT8: 1,
    DATA_TYPE_UINT8: 2,
    DATA_TYPE_INT16: 3,
    DATA_TYPE_UINT16: 4,
    DATA_TYPE_INT32: 5,
    DATA_TYPE_UINT32: 6,
    DATA_TYPE_INT64: 7,
    DATA_TYPE_UINT64: 8,
    DATA_TYPE_FLOAT: 9,
    DATA_TYPE_DOUBLE: 10,
    DATA_TYPE_STRING: 11,
    DATA_TYPE_INT8_ARRAY: 12,
    DATA_TYPE_UINT8_ARRAY: 13,
    DATA_TYPE_INT16_ARRAY: 14,
    DATA_TYPE_UINT16_ARRAY: 15,
    DATA_TYPE_INT32_ARRAY: 16,
    DATA_TYPE_UINT32_ARRAY: 17,
    DATA_TYPE_INT64_ARRAY: 18,
    DATA_TYPE_UINT64_ARRAY: 19,
    DATA_TYPE_FLOAT_ARRAY: 20,
    DATA_TYPE_DOUBLE_ARRAY: 21,
    DATA_TYPE_STRING_ARRAY: 22,
};
const HEADER_TYPES = {
    OM_HEADER_INVALID: 0,
    OM_HEADER_LEGACY: 1,
    OM_HEADER_READ_TRAILER: 2,
};
const ERROR_CODES = {
    ERROR_OK: 0,
};
// Size of the decoder structure
const SIZEOF_DECODER = 104;
let wasmModuleWrapped = null;
let wasmModulePromise = null;
function initWasm() {
    if (wasmModulePromise)
        return wasmModulePromise;
    // Share initialization immediately, including while the dynamic import is pending.
    wasmModulePromise = (async () => {
        try {
            const OmFileFormat = await import('./om_file_format.web.js');
            const wasmModuleRaw = await OmFileFormat.default();
            // Create wrapped module with the expected interface
            wasmModuleWrapped = createWrappedModule(wasmModuleRaw);
            return wasmModuleWrapped;
        }
        catch (error) {
            wasmModulePromise = null;
            throw new Error("Failed to initialize WASM module", {
                cause: error,
            });
        }
    })();
    return wasmModulePromise;
}
function createWrappedModule(rawModule) {
    return {
        // Memory management functions
        _malloc: rawModule._malloc,
        _free: rawModule._free,
        setValue: rawModule.setValue,
        getValue: rawModule.getValue,
        get HEAPU8() {
            return rawModule.HEAPU8;
        },
        // Map all the C functions to their prefixed versions
        om_header_size: rawModule._om_header_size,
        om_header_type: rawModule._om_header_type,
        om_trailer_size: rawModule._om_trailer_size,
        om_trailer_read: rawModule._om_trailer_read,
        om_variable_init: rawModule._om_variable_init,
        om_variable_get_type: rawModule._om_variable_get_type,
        om_variable_get_compression: rawModule._om_variable_get_compression,
        om_variable_get_scale_factor: rawModule._om_variable_get_scale_factor,
        om_variable_get_add_offset: rawModule._om_variable_get_add_offset,
        om_variable_get_dimensions_count: rawModule._om_variable_get_dimensions_count,
        om_variable_get_dimensions_ptr: rawModule._om_variable_get_dimensions,
        om_variable_get_chunks_ptr: rawModule._om_variable_get_chunks,
        om_variable_get_name_ptr: rawModule._om_variable_get_name,
        om_variable_get_children_count: rawModule._om_variable_get_children_count,
        om_variable_get_children: rawModule._om_variable_get_children,
        om_variable_get_scalar: rawModule._om_variable_get_scalar,
        om_decoder_init: rawModule._om_decoder_init,
        om_decoder_init_index_read: rawModule._om_decoder_init_index_read,
        om_decoder_init_data_read: rawModule._om_decoder_init_data_read,
        om_decoder_read_buffer_size: rawModule._om_decoder_read_buffer_size,
        om_decoder_next_index_read: rawModule._om_decoder_next_index_read,
        om_decoder_next_data_read: rawModule._om_decoder_next_data_read,
        om_decoder_decode_chunks: rawModule._om_decoder_decode_chunks,
        // Constants
        ...HEADER_TYPES,
        ...ERROR_CODES,
        ...DATA_TYPES,
        // Additional info
        sizeof_decoder: SIZEOF_DECODER,
    };
}
function getWasmModule() {
    if (!wasmModuleWrapped) {
        throw new Error("WASM module not initialized. Call initWasm() first.");
    }
    return wasmModuleWrapped;
}

class OmFileReader {
    backend;
    wasm;
    variable;
    variableDataPtr;
    metadataCache;
    constructor(backend, wasm) {
        this.backend = backend;
        this.wasm = wasm ?? getWasmModule();
        this.variable = null;
        this.variableDataPtr = null;
        this.metadataCache = new Map();
    }
    /**
     * Static factory method to create and initialize an OmFileReader
     */
    static async create(backend) {
        // Make sure WASM is initialized
        const wasm = await initWasm();
        const reader = new OmFileReader(backend, wasm);
        await reader.initialize();
        return reader;
    }
    async initialize() {
        let variableData;
        // First, try to read the trailer
        const trailerSize = this.wasm.om_trailer_size();
        const fileSize = await this.backend.count();
        if (fileSize < trailerSize) {
            throw new Error("File too small to contain trailer");
        }
        if (fileSize >= trailerSize) {
            const trailerOffset = fileSize - trailerSize;
            const trailerPtr = await this._readDataBlock(trailerOffset, trailerSize);
            let offsetPtr = 0;
            let sizePtr = 0;
            try {
                offsetPtr = this.allocate(8); // 64-bit value
                sizePtr = this.allocate(8);
                const success = this.wasm.om_trailer_read(trailerPtr, offsetPtr, sizePtr);
                if (success) {
                    const offset = Number(this.wasm.getValue(offsetPtr, "i64"));
                    const size = Number(this.wasm.getValue(sizePtr, "i64"));
                    variableData = await this.backend.getBytes(offset, size);
                }
            }
            finally {
                this.wasm._free(trailerPtr);
                this.wasm._free(offsetPtr);
                this.wasm._free(sizePtr);
            }
        }
        // Fallback to legacy header if trailer reading fails
        if (!variableData) {
            const headerSize = this.wasm.om_header_size();
            const headerData = await this.backend.getBytes(0, headerSize);
            const headerPtr = this.allocate(headerData.length);
            try {
                this.wasm.HEAPU8.set(headerData, headerPtr);
                const headerType = this.wasm.om_header_type(headerPtr);
                if (headerType === this.wasm.OM_HEADER_LEGACY) {
                    variableData = headerData;
                }
            }
            finally {
                this.wasm._free(headerPtr);
            }
        }
        if (!variableData) {
            throw new Error("Not a valid OM file");
        }
        // Initialize variable
        const variableDataPtr = this.allocate(variableData.length);
        try {
            this.wasm.HEAPU8.set(variableData, variableDataPtr);
            const variable = this.wasm.om_variable_init(variableDataPtr);
            if (!variable)
                throw new Error("Failed to initialize variable");
            this.variable = variable;
            this.variableDataPtr = variableDataPtr;
        }
        catch (error) {
            this.wasm._free(variableDataPtr);
            throw error;
        }
        return this;
    }
    // Helper method to convert C strings to JS strings
    _getString(strPtr, strLen) {
        const bytes = this.wasm.HEAPU8.subarray(strPtr, strPtr + strLen);
        return new TextDecoder("utf8").decode(bytes);
    }
    dataType() {
        if (this.variable === null)
            throw new Error("Reader not initialized");
        return this.wasm.om_variable_get_type(this.variable);
    }
    compression() {
        if (this.variable === null)
            throw new Error("Reader not initialized");
        return this.wasm.om_variable_get_compression(this.variable);
    }
    scaleFactor() {
        if (this.variable === null)
            throw new Error("Reader not initialized");
        return this.wasm.om_variable_get_scale_factor(this.variable);
    }
    addOffset() {
        if (this.variable === null)
            throw new Error("Reader not initialized");
        return this.wasm.om_variable_get_add_offset(this.variable);
    }
    getDimensions() {
        if (this.variable === null)
            throw new Error("Reader not initialized");
        const count = Number(this.wasm.om_variable_get_dimensions_count(this.variable));
        const dimensionsPtr = this.wasm.om_variable_get_dimensions_ptr(this.variable);
        // Create view directly into WASM memory
        const int64View = new BigInt64Array(this.wasm.HEAPU8.buffer, dimensionsPtr, count);
        return Array.from(int64View, (bigIntVal) => Number(bigIntVal));
    }
    getChunkDimensions() {
        if (this.variable === null)
            throw new Error("Reader not initialized");
        const count = Number(this.wasm.om_variable_get_dimensions_count(this.variable));
        const chunksPtr = this.wasm.om_variable_get_chunks_ptr(this.variable);
        // Create view directly into WASM memory
        const int64View = new BigInt64Array(this.wasm.HEAPU8.buffer, chunksPtr, count);
        return Array.from(int64View, (bigIntVal) => Number(bigIntVal));
    }
    getName() {
        if (this.variable === null)
            throw new Error("Reader not initialized");
        // string length is i16
        const lengthPtr = this.allocate(2);
        try {
            const valuePtr = this.wasm.om_variable_get_name_ptr(this.variable, lengthPtr);
            const size = this.wasm.getValue(lengthPtr, "i16");
            if (size === 0 || valuePtr === 0)
                return null;
            return this._getString(valuePtr, size);
        }
        finally {
            this.wasm._free(lengthPtr);
        }
    }
    numberOfChildren() {
        if (this.variable === null)
            throw new Error("Reader not initialized");
        return this.wasm.om_variable_get_children_count(this.variable);
    }
    async getChild(index) {
        const metadata = this._getChildMetadata(index);
        return metadata ? this.initChildFromOffsetSize(metadata) : null;
    }
    /**
     * Searches direct children by name. Does not search recursively.
     */
    async getChildByName(name) {
        // Check cache first
        const cachedMetadata = this.metadataCache.get(name);
        if (cachedMetadata === null) {
            return null;
        }
        if (cachedMetadata) {
            return await this.initChildFromOffsetSize(cachedMetadata);
        }
        // Search through children and cache metadata
        const numChildren = this.numberOfChildren();
        for (let i = 0; i < numChildren; i++) {
            const metadata = this._getChildMetadata(i);
            if (metadata) {
                const child = await this.initChildFromOffsetSize(metadata);
                let keepChild = false;
                try {
                    const childName = child.getName();
                    if (childName) {
                        this.metadataCache.set(childName, metadata);
                        if (childName === name) {
                            keepChild = true;
                            return child;
                        }
                    }
                }
                finally {
                    if (!keepChild)
                        child.dispose();
                }
            }
        }
        // also remember invalid names
        this.metadataCache.set(name, null);
        return null;
    }
    async initChildFromOffsetSize(offsetSize) {
        const childDataPtr = await this._readDataBlock(offsetSize.offset, offsetSize.size);
        try {
            const childReader = new OmFileReader(this.backend, this.wasm);
            const variable = this.wasm.om_variable_init(childDataPtr);
            if (!variable)
                throw new Error("Failed to initialize variable");
            childReader.variable = variable;
            childReader.variableDataPtr = childDataPtr;
            return childReader;
        }
        catch (error) {
            this.wasm._free(childDataPtr);
            throw error;
        }
    }
    /**
     * Get child metadata by index.
     */
    _getChildMetadata(index) {
        if (this.variable === null)
            throw new Error("Reader not initialized");
        const offsetPtr = this.allocate(8);
        let sizePtr = 0;
        try {
            sizePtr = this.allocate(8);
            const success = this.wasm.om_variable_get_children(this.variable, index, 1, offsetPtr, sizePtr);
            if (!success)
                return null;
            return {
                offset: Number(this.wasm.getValue(offsetPtr, "i64")),
                size: Number(this.wasm.getValue(sizePtr, "i64")),
            };
        }
        finally {
            this.wasm._free(offsetPtr);
            this.wasm._free(sizePtr);
        }
    }
    /**
     * Find a variable by its path (e.g., "parent/child/grandchild")
     */
    async findByPath(path) {
        const parts = path.split("/").filter((s) => s.length > 0);
        return await this.navigatePath(parts);
    }
    /**
     * Navigate through a path recursively
     */
    async navigatePath(parts) {
        if (parts.length === 0) {
            return null;
        }
        const child = await this.getChildByName(parts[0]);
        if (child) {
            if (parts.length === 1) {
                return child;
            }
            else {
                return await child.navigatePath(parts.slice(1));
            }
        }
        return null;
    }
    // Method to read scalar values
    readScalar(dataType) {
        if (this.variable === null)
            throw new Error("Reader not initialized");
        if (this.dataType() !== dataType.valueOf()) {
            return null;
        }
        // Allocate memory for output parameters
        const ptrPtr = this.allocate(4); // pointer to pointer
        let sizePtr = 0;
        try {
            sizePtr = this.allocate(8); // u64
            const error = this.wasm.om_variable_get_scalar(this.variable, ptrPtr, sizePtr);
            if (error !== this.wasm.ERROR_OK) {
                return null;
            }
            const dataPtr = this.wasm.getValue(ptrPtr, "*");
            if (dataPtr === 0) {
                return null;
            }
            // Read data based on type
            let result;
            // TODO: Support Int64 and Uint64
            switch (dataType) {
                case OmDataType.Int8:
                    result = this.wasm.getValue(dataPtr, "i8");
                    break;
                case OmDataType.Uint8:
                    result = (this.wasm.getValue(dataPtr, "i8") & 0xff);
                    break;
                case OmDataType.Int16:
                    result = this.wasm.getValue(dataPtr, "i16");
                    break;
                case OmDataType.Uint16:
                    result = (this.wasm.getValue(dataPtr, "i16") & 0xffff);
                    break;
                case OmDataType.Int32:
                    result = this.wasm.getValue(dataPtr, "i32");
                    break;
                case OmDataType.Uint32:
                    result = (this.wasm.getValue(dataPtr, "i32") >>> 0);
                    break;
                case OmDataType.Int64:
                    result = this.wasm.getValue(dataPtr, "i64");
                    break;
                case OmDataType.Uint64:
                    // convert to unsigned BigInt
                    {
                        const val = this.wasm.getValue(dataPtr, "i64");
                        result = (val & BigInt("0xFFFFFFFFFFFFFFFF"));
                    }
                    break;
                case OmDataType.Float:
                    result = this.wasm.getValue(dataPtr, "float");
                    break;
                case OmDataType.Double:
                    result = this.wasm.getValue(dataPtr, "double");
                    break;
                case OmDataType.String:
                    {
                        const size = Number(this.wasm.getValue(sizePtr, "i64"));
                        if (size === 0) {
                            return null;
                        }
                        result = this._getString(dataPtr, size);
                    }
                    break;
                default:
                    result = null;
            }
            return result;
        }
        finally {
            this.wasm._free(ptrPtr);
            this.wasm._free(sizePtr);
        }
    }
    newIndexRead(decoderPtr) {
        // Size of OmDecoder_indexRead_t
        const sizeOfRange = 16; // 8 bytes for lowerBound + 8 bytes for upperBound
        const sizeOfIndexRead = 8 + 8 + sizeOfRange * 3; // offset + count + 3 range structs
        // Allocate the memory
        const indexReadPtr = this.allocate(sizeOfIndexRead);
        try {
            this.wasm.om_decoder_init_index_read(decoderPtr, indexReadPtr);
            return indexReadPtr;
        }
        catch (error) {
            this.wasm._free(indexReadPtr);
            throw error;
        }
    }
    newDataRead(indexReadPtr) {
        // Size of OmDecoder_dataRead_t
        const sizeOfRange = 16; // 8 bytes for lowerBound + 8 bytes for upperBound
        const sizeOfDataRead = 8 + 8 + sizeOfRange * 3; // offset + count + 3 range structs
        // Allocate the memory
        const dataReadPtr = this.allocate(sizeOfDataRead);
        try {
            this.wasm.om_decoder_init_data_read(dataReadPtr, indexReadPtr);
            return dataReadPtr;
        }
        catch (error) {
            this.wasm._free(dataReadPtr);
            throw error;
        }
    }
    allocateTypedArray(dataType, size, useSharedBuffer = false) {
        if (useSharedBuffer && typeof SharedArrayBuffer === "undefined") {
            throw new Error("SharedArrayBuffer is not available in this environment");
        }
        // Type-safe mapping of data types to their constructors and byte sizes
        const typeInfo = {
            [this.wasm.DATA_TYPE_INT8_ARRAY]: { constructor: (Int8Array), bytes: 1 },
            [this.wasm.DATA_TYPE_UINT8_ARRAY]: { constructor: (Uint8Array), bytes: 1 },
            [this.wasm.DATA_TYPE_INT16_ARRAY]: { constructor: (Int16Array), bytes: 2 },
            [this.wasm.DATA_TYPE_UINT16_ARRAY]: { constructor: (Uint16Array), bytes: 2 },
            [this.wasm.DATA_TYPE_INT32_ARRAY]: { constructor: (Int32Array), bytes: 4 },
            [this.wasm.DATA_TYPE_UINT32_ARRAY]: { constructor: (Uint32Array), bytes: 4 },
            [this.wasm.DATA_TYPE_INT64_ARRAY]: { constructor: (BigInt64Array), bytes: 8 },
            [this.wasm.DATA_TYPE_UINT64_ARRAY]: { constructor: (BigUint64Array), bytes: 8 },
            [this.wasm.DATA_TYPE_FLOAT_ARRAY]: { constructor: (Float32Array), bytes: 4 },
            [this.wasm.DATA_TYPE_DOUBLE_ARRAY]: { constructor: (Float64Array), bytes: 8 },
        };
        const info = typeInfo[dataType];
        const byteLength = size * info.bytes;
        if (useSharedBuffer) {
            // In browsers, crossOriginIsolated must be true; in Node, it's undefined (so skip check)
            if (typeof SharedArrayBuffer === "undefined" ||
                (typeof crossOriginIsolated !== "undefined" && !crossOriginIsolated)) {
                throw new Error("SharedArrayBuffer is not available in this environment");
            }
            const sharedBuffer = new SharedArrayBuffer(byteLength);
            return new info.constructor(sharedBuffer);
        }
        else {
            const normalBuffer = new ArrayBuffer(byteLength);
            return new info.constructor(normalBuffer);
        }
    }
    /**
     * Reads data from the file and returns a new TypedArray of the requested type.
     *
     * @param options Options for reading, including:
     *   - type: The data type to read.
     *   - ranges: Array of dimension ranges to read.
     *   - prefetch: Whether to prefetch data (default: true).
     *   - intoSAB: Use SharedArrayBuffer for output (default: false).
     *   - ioSizeMax: Maximum I/O size (default: 65536).
     *   - ioSizeMerge: Merge threshold for I/O operations (default: 2048).
     */
    async read(options) {
        const { type, ranges, prefetch = true, prefetchConcurrency = 10, intoSAB = false, ioSizeMax = BigInt(65536), ioSizeMerge = BigInt(2048), signal, } = options;
        // Calculate output dimensions
        const outDims = ranges.map((range) => Number(range.end - range.start));
        const totalSize = outDims.reduce((a, b) => a * b, 1);
        const output = this.allocateTypedArray(type, totalSize, intoSAB);
        await this.readInto({ type, output, ranges, ioSizeMax, ioSizeMerge, prefetch, prefetchConcurrency, signal });
        return output;
    }
    /**
     * Reads data into an existing TypedArray with specified dimension ranges.
     *
     * @param options Options for reading, including:
     *   - type: The data type to read.
     *   - output: The TypedArray to read data into.
     *   - ranges: Array of dimension ranges to read.
     *   - prefetch: Whether to prefetch data (default: true).
     *   - ioSizeMax: Maximum I/O size (default: 65536).
     *   - ioSizeMerge: Merge threshold for I/O operations (default: 2048).
     */
    async readInto(options) {
        const { type, output, ranges, prefetch = true, prefetchConcurrency = 10, ioSizeMax = BigInt(65536), ioSizeMerge = BigInt(2048), signal, } = options;
        if (this.dataType() !== type) {
            throw new Error(`Invalid data type: expected ${this.dataType()}, got ${type}`);
        }
        const nDims = ranges.length;
        const fileDims = this.getDimensions();
        // Validate dimension counts
        if (fileDims.length !== nDims) {
            throw new Error(`Mismatched dimensions: file has ${fileDims.length}, request has ${nDims}`);
        }
        // Verify output size before starting
        const totalElements = ranges.reduce((acc, r) => acc * Number(r.end - r.start), 1);
        if (output.length < totalElements) {
            throw new Error(`Output array is too small: needs ${totalElements} elements, has ${output.length}`);
        }
        await this._runWithDecoder(ranges, ioSizeMax, ioSizeMerge, async (decoderPtr) => {
            if (prefetch) {
                await this.decodePrefetch(decoderPtr, prefetchConcurrency, signal);
            }
            await this.decode(decoderPtr, output, signal);
        }, signal);
    }
    /**
     * Warms up the backend cache by requesting the necessary data blocks
     * without decoding them or copying them to a TypedArray.
     */
    async readPrefetch(options) {
        const { ranges, prefetchConcurrency = 20, ioSizeMax = BigInt(65536), ioSizeMerge = BigInt(2048), signal } = options;
        await this._runWithDecoder(ranges, ioSizeMax, ioSizeMerge, async (decoderPtr) => {
            await this.decodePrefetch(decoderPtr, prefetchConcurrency, signal);
        }, signal);
    }
    async decodePrefetch(decoderPtr, concurrency = 10, signal) {
        if (!this.backend.collectPrefetchTasks)
            return;
        const allTasks = [];
        await this._iterateDataBlocks(decoderPtr, async (dataReadPtr) => {
            const dataOffset = Number(this.wasm.getValue(dataReadPtr, "i64"));
            const dataCount = Number(this.wasm.getValue(dataReadPtr + 8, "i64"));
            const tasks = await this.backend.collectPrefetchTasks(dataOffset, dataCount, signal);
            allTasks.push(...tasks);
        }, signal);
        if (allTasks.length > 0) {
            await runLimited(allTasks, concurrency, signal);
        }
    }
    async decode(decoderPtr, outputArray, signal) {
        const outputPtr = this.allocate(outputArray.byteLength);
        let chunkBufferPtr = 0;
        let errorPtr = 0;
        try {
            const chunkBufferSize = Number(this.wasm.om_decoder_read_buffer_size(decoderPtr));
            chunkBufferPtr = this.allocate(chunkBufferSize);
            errorPtr = this.allocate(4);
            this.wasm.setValue(errorPtr, this.wasm.ERROR_OK, "i32");
            await this._iterateDataBlocks(decoderPtr, async (dataReadPtr) => {
                const dataOffset = Number(this.wasm.getValue(dataReadPtr, "i64"));
                const dataCount = Number(this.wasm.getValue(dataReadPtr + 8, "i64"));
                const chunkIndexPtr = dataReadPtr + 32; // offset(8), count(8), indexRange(16)
                // Get the compressed data from the backend
                const dataBlockPtr = await this._readDataBlock(dataOffset, dataCount, signal);
                try {
                    const success = this.wasm.om_decoder_decode_chunks(decoderPtr, chunkIndexPtr, dataBlockPtr, BigInt(dataCount), outputPtr, chunkBufferPtr, errorPtr);
                    if (!success) {
                        throw new Error(`Decoder failed: error ${this.wasm.getValue(errorPtr, "i32")}`);
                    }
                }
                finally {
                    this.wasm._free(dataBlockPtr);
                }
            }, signal);
            this.copyToTypedArray(outputPtr, outputArray);
        }
        finally {
            this.wasm._free(errorPtr);
            this.wasm._free(chunkBufferPtr);
            this.wasm._free(outputPtr);
        }
    }
    /**
     * Internal helper to set up the decoder and execute a task.
     * Handles memory allocation and cleanup for ranges and the decoder.
     */
    async _runWithDecoder(ranges, ioSizeMax, ioSizeMerge, task, signal) {
        throwIfAborted(signal);
        if (this.variable === null)
            throw new Error("Reader not initialized");
        const nDims = ranges.length;
        const fileDims = this.getDimensions();
        if (fileDims.length !== nDims) {
            throw new Error(`Mismatched dimensions: file has ${fileDims.length}, request has ${nDims}`);
        }
        const outDims = ranges.map((range) => range.end - range.start);
        // Allocate memory for dimension arrays
        const readOffsetPtr = this.allocate(nDims * 8);
        let readCountPtr = 0;
        let intoCubeOffsetPtr = 0;
        let intoCubeDimensionPtr = 0;
        try {
            readCountPtr = this.allocate(nDims * 8);
            intoCubeOffsetPtr = this.allocate(nDims * 8);
            intoCubeDimensionPtr = this.allocate(nDims * 8);
            for (let i = 0; i < nDims; i++) {
                if (ranges[i].start < 0 || ranges[i].end > fileDims[i] || ranges[i].start >= ranges[i].end) {
                    throw new Error(`Invalid range for dimension ${i}: ${JSON.stringify(ranges[i])}`);
                }
                this.wasm.setValue(readOffsetPtr + i * 8, BigInt(ranges[i].start), "i64");
                this.wasm.setValue(readCountPtr + i * 8, BigInt(outDims[i]), "i64");
                this.wasm.setValue(intoCubeOffsetPtr + i * 8, BigInt(0), "i64");
                this.wasm.setValue(intoCubeDimensionPtr + i * 8, BigInt(outDims[i]), "i64");
            }
            const decoderPtr = this.allocate(this.wasm.sizeof_decoder);
            try {
                const error = this.wasm.om_decoder_init(decoderPtr, this.variable, BigInt(nDims), readOffsetPtr, readCountPtr, intoCubeOffsetPtr, intoCubeDimensionPtr, ioSizeMerge, ioSizeMax);
                if (error !== this.wasm.ERROR_OK) {
                    throw new Error(`Decoder initialization failed: error code ${error}`);
                }
                // Run the specific work (decode or prefetch)
                await task(decoderPtr);
            }
            finally {
                this.wasm._free(decoderPtr);
            }
        }
        finally {
            this.wasm._free(readOffsetPtr);
            this.wasm._free(readCountPtr);
            this.wasm._free(intoCubeOffsetPtr);
            this.wasm._free(intoCubeDimensionPtr);
        }
    }
    async _iterateDataBlocks(decoderPtr, callback, signal) {
        const errorPtr = this.allocate(4);
        let indexReadPtr = 0;
        try {
            this.wasm.setValue(errorPtr, this.wasm.ERROR_OK, "i32");
            indexReadPtr = this.newIndexRead(decoderPtr);
            // Loop over index blocks
            while (this.wasm.om_decoder_next_index_read(decoderPtr, indexReadPtr)) {
                throwIfAborted(signal);
                const indexOffset = Number(this.wasm.getValue(indexReadPtr, "i64"));
                const indexCount = Number(this.wasm.getValue(indexReadPtr + 8, "i64"));
                // Get bytes for index-read
                const indexDataPtr = await this._readDataBlock(indexOffset, indexCount, signal);
                let dataReadPtr = 0;
                try {
                    dataReadPtr = this.newDataRead(indexReadPtr);
                    // Loop over data blocks described by this index block
                    while (this.wasm.om_decoder_next_data_read(decoderPtr, dataReadPtr, indexDataPtr, BigInt(indexCount), errorPtr)) {
                        throwIfAborted(signal);
                        await callback(dataReadPtr, indexDataPtr, BigInt(indexCount));
                    }
                    // Check for errors after the data_read loop finishes for this index block
                    const error = this.wasm.getValue(errorPtr, "i32");
                    if (error !== this.wasm.ERROR_OK) {
                        throw new Error(`Data read iteration error: ${error}`);
                    }
                }
                finally {
                    this.wasm._free(dataReadPtr);
                    this.wasm._free(indexDataPtr);
                }
            }
        }
        finally {
            this.wasm._free(indexReadPtr);
            this.wasm._free(errorPtr);
        }
    }
    allocate(size) {
        // Prevent size_t truncation and make zero-length allocations unambiguous.
        if (!Number.isSafeInteger(size) || size < 0 || size > 0xffffffff) {
            throw new RangeError(`Invalid WASM allocation size: ${size}`);
        }
        const ptr = this.wasm._malloc(Math.max(1, size));
        if (ptr === 0)
            throw new Error(`Failed to allocate ${size} bytes of WASM memory`);
        return ptr;
    }
    async _readDataBlock(offset, size, signal) {
        const data = await this.backend.getBytes(offset, size, signal);
        const ptr = this.allocate(data.length);
        try {
            this.wasm.HEAPU8.set(data, ptr);
            return ptr;
        }
        catch (error) {
            this.wasm._free(ptr);
            throw error;
        }
    }
    /**
     * Helper method to copy data from WASM memory to a TypedArray with the correct type
     */
    copyToTypedArray(sourcePtr, targetArray) {
        switch (targetArray.constructor) {
            case Float32Array:
                targetArray.set(new Float32Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
                break;
            case Float64Array:
                targetArray.set(new Float64Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
                break;
            case Int8Array:
                targetArray.set(new Int8Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
                break;
            case Uint8Array:
                targetArray.set(new Uint8Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
                break;
            case Int16Array:
                targetArray.set(new Int16Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
                break;
            case Uint16Array:
                targetArray.set(new Uint16Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
                break;
            case Int32Array:
                targetArray.set(new Int32Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
                break;
            case Uint32Array:
                targetArray.set(new Uint32Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
                break;
            case BigInt64Array:
                targetArray.set(new BigInt64Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
                break;
            case BigUint64Array:
                targetArray.set(new BigUint64Array(this.wasm.HEAPU8.buffer, sourcePtr, targetArray.length));
                break;
            default:
                throw new Error("Unsupported TypedArray type in copyToTypedArray");
        }
    }
    // Clean up resources when done
    dispose() {
        if (this.variableDataPtr !== null) {
            this.wasm._free(this.variableDataPtr);
            this.variableDataPtr = null;
        }
        this.variable = null;
    }
}

export { OmDataType, OmFileReader };
