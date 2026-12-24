'use strict';
const fs = require('fs');
const path = require('path');

// Values of the LogLevel enum in Device OS
const DeviceLogLevel = {
	all: 1,
	trace: 1,
	info: 30,
	warn: 40,
	error: 50,
	panic: 60,
	none: 70
};

// The test application keeps the filters in the backup RAM
const MAX_ENCODED_FILTER_LENGTH = 127;

/**
 * Convert category filters to the format expected by the test application.
 *
 * @param {String} filter Filters in the format `category1=level1,category2=level2`.
 * @returns {String} Filters with the levels replaced by their numeric values.
 */
function encodeDeviceLogFilter(filter) {
	if (typeof filter !== 'string') {
		throw new Error('must be a string');
	}
	const encoded = filter.split(',').map(s => s.trim()).filter(s => s).map(s => {
		const m = s.match(/^([^=\s]+)=(\w+)$/);
		if (!m) {
			throw new Error(`invalid filter "${s}", expected CATEGORY=LEVEL`);
		}
		const [, category, level] = m;
		if (!Object.hasOwn(DeviceLogLevel, level)) {
			throw new Error(`unknown logging level "${level}", expected one of: ${Object.keys(DeviceLogLevel).join(', ')}`);
		}
		return `${category}=${DeviceLogLevel[level]}`;
	}).join(',');
	if (Buffer.byteLength(encoded) > MAX_ENCODED_FILTER_LENGTH) {
		throw new Error('filter is too long');
	}
	return encoded;
}

/**
 * File to which the logging output of a device is saved.
 */
class DeviceLogFile {
	constructor({ file, log }) {
		this._file = file; // Path to the file
		this._log = log; // Logger instance
		this._lastMark = null; // Last mark if there was no logging output since then
		this._lineStarted = false; // Whether the last line is incomplete
		this._failed = false; // Whether an error was reported
	}

	write(data) {
		data = data.replace(/\r/g, '');
		if (data) {
			this._append(data);
			this._lastMark = null;
			this._lineStarted = !data.endsWith('\n');
		}
	}

	// Writes a line with the current time. Repeated marks are skipped
	mark(text) {
		if (text !== this._lastMark) {
			this._append(`${this._lineStarted ? '\n' : ''}=== ${new Date().toISOString()} ${text}\n`);
			this._lastMark = text;
			this._lineStarted = false;
		}
	}

	// Never throws, a failure to save the log must not affect the test
	_append(data) {
		try {
			fs.mkdirSync(path.dirname(this._file), { recursive: true });
			fs.appendFileSync(this._file, data);
		} catch (err) {
			if (!this._failed) {
				this._log.warn(`Failed to save device log: ${err.message}`);
				this._failed = true;
			}
		}
	}
}

module.exports = {
	DeviceLogLevel,
	DeviceLogFile,
	encodeDeviceLogFilter
};
