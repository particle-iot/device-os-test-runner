'use strict';
const { expect } = require('../test');
const { encodeDeviceLogFilter } = require('./device-log');

describe('encodeDeviceLogFilter()', () => {
	it('replaces level names with their values', () => {
		expect(encodeDeviceLogFilter('ncp.at=all,comm.coap=info, app=none')).to.equal('ncp.at=1,comm.coap=30,app=70');
	});

	it('accepts an empty filter', () => {
		expect(encodeDeviceLogFilter('')).to.equal('');
	});

	it('rejects malformed filters', () => {
		for (const s of ['ncp.at', 'ncp.at=', '=info', 'ncp at=info', 'ncp.at=info=warn']) {
			expect(() => encodeDeviceLogFilter(s)).to.throw('invalid filter');
		}
	});

	it('rejects unknown levels', () => {
		expect(() => encodeDeviceLogFilter('ncp.at=foo')).to.throw('unknown logging level "foo"');
		expect(() => encodeDeviceLogFilter('ncp.at=toString')).to.throw('unknown logging level "toString"');
	});

	it('rejects filters that do not fit in the memory of the test application', () => {
		expect(encodeDeviceLogFilter(`${'a'.repeat(124)}=info`)).to.have.length(127);
		expect(() => encodeDeviceLogFilter(`${'a'.repeat(125)}=info`)).to.throw('too long');
	});
});
