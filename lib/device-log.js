'use strict';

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

module.exports = {
	DeviceLogLevel,
	encodeDeviceLogFilter
};
