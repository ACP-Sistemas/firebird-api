'use strict';

const crypto = require('crypto');
const Firebird = require('node-firebird');
const connection = require('../database/connection');

function validateSelectOnly(sql) {
    const trimmedSql = sql.trim().toUpperCase();
    if (!trimmedSql.startsWith('SELECT ')) {
        throw new Error('Only SELECT queries are allowed');
    }
    if (trimmedSql.includes(';')) {
        throw new Error('Multiple statements are not allowed');
    }
}

function validateIdentifier(name) {
    return typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

function parsePrimaryKey(pk) {
    if (!pk || typeof pk !== 'string') {
        return null;
    }

    const pairs = pk.split(';');
    const parsed = {};

    for (const pair of pairs) {
        const [key, ...valueParts] = pair.split(':');
        if (!key || valueParts.length === 0) {
            return null;
        }

        const value = valueParts.join(':');

        if (!validateIdentifier(key)) {
            return null;
        }

        parsed[key.trim()] = value;
    }

    return Object.keys(parsed).length ? parsed : null;
}

function parseIfNoneMatch(value) {
    if (!value) {
        return null;
    }

    const trimmed = value.split(',')[0].trim();
    const cleaned = trimmed.replace(/^W\//i, '').trim();
    if (cleaned.startsWith('"') && cleaned.endsWith('"')) {
        return cleaned.slice(1, -1);
    }

    return cleaned;
}

function detectMimeType(firstChunk) {
    if (!firstChunk || firstChunk.length < 4) {
        return 'application/octet-stream';
    }

    const signature = firstChunk.slice(0, 12);

    if (signature.slice(0, 4).equals(Buffer.from([0x25, 0x50, 0x44, 0x46]))) {
        return 'application/pdf';
    }

    if (signature.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) {
        return 'image/png';
    }

    if (signature.slice(0, 3).equals(Buffer.from([0xFF, 0xD8, 0xFF]))) {
        return 'image/jpeg';
    }

    if (signature.slice(0, 6).equals(Buffer.from('GIF87a')) || signature.slice(0, 6).equals(Buffer.from('GIF89a'))) {
        return 'image/gif';
    }

    if (signature.slice(0, 2).equals(Buffer.from([0x42, 0x4D]))) {
        return 'image/bmp';
    }

    if (signature.slice(0, 4).equals(Buffer.from([0x49, 0x49, 0x2A, 0x00])) || signature.slice(0, 4).equals(Buffer.from([0x4D, 0x4D, 0x00, 0x2A]))) {
        return 'image/tiff';
    }

    if (signature.slice(0, 4).equals(Buffer.from('RIFF')) && signature.slice(8, 12).equals(Buffer.from('WEBP'))) {
        return 'image/webp';
    }

    if (signature.slice(0, 4).equals(Buffer.from([0x50, 0x4B, 0x03, 0x04]))) {
        return 'application/zip';
    }

    return 'application/octet-stream';
}

function parseRangeHeader(rangeHeader, size) {
    if (!rangeHeader || typeof rangeHeader !== 'string') {
        return null;
    }

    const rangeMatch = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
    if (!rangeMatch) {
        return null;
    }

    const [_, startToken, endToken] = rangeMatch;
    let start;
    let end;

    if (startToken === '' && endToken === '') {
        return null;
    }

    if (startToken === '') {
        const suffixLength = parseInt(endToken, 10);
        if (Number.isNaN(suffixLength) || suffixLength <= 0) {
            return null;
        }
        start = Math.max(size - suffixLength, 0);
        end = size - 1;
    } else {
        start = parseInt(startToken, 10);
        end = endToken === '' ? size - 1 : parseInt(endToken, 10);
        if (Number.isNaN(start) || Number.isNaN(end)) {
            return null;
        }
    }

    if (start < 0 || end < start || start >= size) {
        return null;
    }

    end = Math.min(end, size - 1);
    return { start, end };
}

async function computeBlobMetadata(blobFunction) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        let length = 0;
        let firstChunk = null;

        blobFunction((error, name, event) => {
            if (error) {
                return reject(error);
            }

            event.on('data', (chunk) => {
                if (!Buffer.isBuffer(chunk)) {
                    chunk = Buffer.from(chunk, 'binary');
                }

                if (!firstChunk) {
                    firstChunk = chunk;
                }

                hash.update(chunk);
                length += chunk.length;
            });

            event.on('end', () => {
                resolve({
                    hash: hash.digest('hex'),
                    length,
                    mimeType: detectMimeType(firstChunk)
                });
            });

            event.on('error', (error) => {
                reject(error);
            });
        });
    });
}

async function streamBlobToResponse(blobFunction, response, range) {
    return new Promise((resolve, reject) => {
        let position = 0;
        let remaining = range ? range.end - range.start + 1 : null;

        blobFunction((error, name, event) => {
            if (error) {
                return reject(error);
            }

            event.on('data', (chunk) => {
                if (!Buffer.isBuffer(chunk)) {
                    chunk = Buffer.from(chunk, 'binary');
                }

                if (remaining === 0) {
                    return;
                }

                let offset = 0;
                const chunkLength = chunk.length;

                if (range && position + chunkLength <= range.start) {
                    position += chunkLength;
                    return;
                }

                if (range && position < range.start) {
                    offset = range.start - position;
                }

                if (range) {
                    const available = chunkLength - offset;
                    const toSend = Math.min(available, remaining);
                    response.write(chunk.slice(offset, offset + toSend));
                    remaining -= toSend;
                    position += chunkLength;
                    return;
                }

                response.write(chunk);
                position += chunkLength;
            });

            event.on('end', () => {
                resolve();
            });

            event.on('error', (error) => {
                reject(error);
            });
        });
    });
}

module.exports = {
    async query(request, response) {
        try {
            const { sql } = request.body;

            const readonly = process.env.FIREBIRDAPI_READONLY;

            if (readonly === 'true') {
                validateSelectOnly(sql);
            }

            const results = await connection.query(sql);

            response.header('X-Total-Count', results ? results.length : 0);

            return response.json(results);

        } catch (error) {
            return response.json({ error: error.toString() });
        }
    },

    async blob(request, response) {
        let db;

        try {
            const { table, pk, column } = request.query;

            if (!table || !pk || !column) {
                return response.status(400).json({ error: 'table, pk and column query parameters are required' });
            }

            if (!validateIdentifier(table) || !validateIdentifier(column)) {
                return response.status(400).json({ error: 'Invalid table or column name' });
            }

            const keyColumns = parsePrimaryKey(pk);
            if (!keyColumns) {
                return response.status(400).json({ error: 'Invalid pk format' });
            }

            const whereClauses = [];
            for (const key of Object.keys(keyColumns)) {
                if (!validateIdentifier(key)) {
                    return response.status(400).json({ error: 'Invalid pk column name' });
                }
                whereClauses.push(`${key} = ${Firebird.escape(keyColumns[key])}`);
            }

            const sql = `SELECT ${column} FROM ${table} WHERE ${whereClauses.join(' AND ')}`;
            db = await connection.attach();

            const rows = await connection.queryOnDb(db, sql);
            if (!rows || rows.length === 0) {
                db.detach();
                return response.status(404).json({ error: 'Record not found' });
            }

            const row = rows[0];
            const blobFunction = row[column];

            if (blobFunction === null || blobFunction === undefined) {
                db.detach();
                return response.status(410).json({ error: 'Blob not available' });
            }

            if (typeof blobFunction !== 'function') {
                db.detach();
                return response.status(400).json({ error: 'Requested column is not a blob' });
            }

            const metadata = await computeBlobMetadata(blobFunction);
            const etagValue = `sha256-${metadata.hash}`;
            const requestEtag = parseIfNoneMatch(request.headers['if-none-match']);

            if (requestEtag && requestEtag === etagValue) {
                db.detach();
                return response.status(304).set('ETag', `"${etagValue}"`).end();
            }

            const rangeHeader = request.headers.range;
            const range = parseRangeHeader(rangeHeader, metadata.length);
            if (rangeHeader && !range) {
                db.detach();
                return response.status(416).set('Content-Range', `bytes */${metadata.length}`).end();
            }

            const status = range ? 206 : 200;
            const contentLength = range ? (range.end - range.start + 1) : metadata.length;

            response.status(status);
            response.set('Content-Type', metadata.mimeType || 'application/octet-stream');
            response.set('ETag', `"${etagValue}"`);
            response.set('Accept-Ranges', 'bytes');
            response.set('Content-Length', String(contentLength));

            if (range) {
                response.set('Content-Range', `bytes ${range.start}-${range.end}/${metadata.length}`);
            }

            const secondRows = await connection.queryOnDb(db, sql);
            if (!secondRows || secondRows.length === 0) {
                db.detach();
                return response.status(410).json({ error: 'Blob no longer available' });
            }

            const secondRow = secondRows[0];
            const secondBlobFunction = secondRow[column];
            if (secondBlobFunction === null || secondBlobFunction === undefined) {
                db.detach();
                return response.status(410).json({ error: 'Blob no longer available' });
            }

            if (typeof secondBlobFunction !== 'function') {
                db.detach();
                return response.status(400).json({ error: 'Requested column is not a blob' });
            }

            let ended = false;
            const cleanup = () => {
                if (ended) {
                    return;
                }
                ended = true;
                if (db) {
                    db.detach();
                }
            };

            response.on('close', cleanup);
            response.on('finish', cleanup);

            try {
                await streamBlobToResponse(secondBlobFunction, response, range);
                response.end();
            } catch (streamError) {
                cleanup();
                if (!response.headersSent) {
                    response.status(500).json({ error: streamError.toString() });
                }
            }

        } catch (error) {
            if (db) {
                db.detach();
            }
            return response.status(500).json({ error: error.toString() });
        }
    }
};