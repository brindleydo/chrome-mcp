import zlib from "node:zlib";

/** Minimal decoder for the 8-bit non-interlaced PNGs Chrome produces. Returns RGBA pixels. */
export function decodePng(buf) {
	let pos = 8;
	let width = 0;
	let height = 0;
	let channels = 0;
	const idat = [];
	while (pos < buf.length) {
		const len = buf.readUInt32BE(pos);
		const type = buf.toString("ascii", pos + 4, pos + 8);
		const data = buf.subarray(pos + 8, pos + 8 + len);
		if (type === "IHDR") {
			width = data.readUInt32BE(0);
			height = data.readUInt32BE(4);
			if (data[8] !== 8) throw new Error(`Unsupported PNG bit depth ${data[8]}`);
			if (data[12]) throw new Error("Interlaced PNG not supported");
			channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[data[9]];
			if (!channels) throw new Error(`Unsupported PNG color type ${data[9]}`);
		} else if (type === "IDAT") idat.push(data);
		else if (type === "IEND") break;
		pos += 12 + len;
	}

	const raw = zlib.inflateSync(Buffer.concat(idat));
	const stride = width * channels;
	const out = Buffer.alloc(width * height * 4);
	let prev = Buffer.alloc(stride);
	let p = 0;
	for (let y = 0; y < height; y++) {
		const filter = raw[p++];
		const line = Buffer.from(raw.subarray(p, p + stride));
		p += stride;
		for (let i = 0; i < stride; i++) {
			const a = i >= channels ? line[i - channels] : 0;
			const b = prev[i];
			const c = i >= channels ? prev[i - channels] : 0;
			let v = line[i];
			if (filter === 1) v += a;
			else if (filter === 2) v += b;
			else if (filter === 3) v += (a + b) >> 1;
			else if (filter === 4) {
				const pa = Math.abs(b - c);
				const pb = Math.abs(a - c);
				const pc = Math.abs(a + b - 2 * c);
				v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
			}
			line[i] = v & 255;
		}
		for (let x = 0; x < width; x++) {
			const o = (y * width + x) * 4;
			const s = x * channels;
			if (channels >= 3) {
				out[o] = line[s];
				out[o + 1] = line[s + 1];
				out[o + 2] = line[s + 2];
				out[o + 3] = channels === 4 ? line[s + 3] : 255;
			} else {
				out[o] = out[o + 1] = out[o + 2] = line[s];
				out[o + 3] = channels === 2 ? line[s + 1] : 255;
			}
		}
		prev = line;
	}
	return { width, height, data: out };
}

/** Pixel size of a PNG or JPEG buffer. */
export function imageSize(buf) {
	if (buf[0] === 0x89 && buf.toString("ascii", 1, 4) === "PNG") return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
	if (buf[0] === 0xff && buf[1] === 0xd8) {
		let i = 2;
		while (i < buf.length) {
			if (buf[i] !== 0xff) return null;
			const marker = buf[i + 1];
			const len = buf.readUInt16BE(i + 2);
			if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
			i += 2 + len;
		}
	}
	if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 12, 16) === "VP8 ") return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
	return null;
}

export const hex = (r, g, b) => "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
