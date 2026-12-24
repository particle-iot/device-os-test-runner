'use strict';
const { expect, sinon } = require('../test');
const { DeviceLogFile, encodeDeviceLogFilter } = require('./device-log');

const tmp = require('tmp');

const fs = require('fs');
const path = require('path');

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

describe('DeviceLogFile', () => {
	const TIME = '2026-12-25T10:00:00.000Z';
	let dir;
	let file;
	let log;
	let logFile;

	beforeEach(() => {
		sinon.useFakeTimers(new Date(TIME));
		dir = tmp.dirSync({ unsafeCleanup: true });
		file = path.join(dir.name, 'suite', 'attempt-1_dev.log');
		log = { warn: sinon.stub() };
		logFile = new DeviceLogFile({ file, log });
	});

	afterEach(() => {
		sinon.restore();
		dir.removeCallback();
	});

	it('saves the output and puts marks on separate lines', () => {
		logFile.mark('test started');
		logFile.write('line 1\r\nline');
		logFile.write(' 2\r');
		logFile.write('\nline 3');
		logFile.mark('test passed');
		expect(fs.readFileSync(file, 'utf8')).to.equal(
			`=== ${TIME} test started\nline 1\nline 2\nline 3\n=== ${TIME} test passed\n`);
	});

	it('does not repeat a mark until there is new output', () => {
		logFile.mark('error');
		logFile.mark('error');
		logFile.write('');
		logFile.mark('error');
		logFile.write('a\n');
		logFile.mark('error');
		expect(fs.readFileSync(file, 'utf8')).to.equal(`=== ${TIME} error\na\n=== ${TIME} error\n`);
	});

	it('appends to an existing file', () => {
		logFile.write('a\n');
		new DeviceLogFile({ file, log }).write('b\n');
		expect(fs.readFileSync(file, 'utf8')).to.equal('a\nb\n');
	});

	it('warns once if the file cannot be written', () => {
		fs.mkdirSync(file, { recursive: true });
		logFile.write('a');
		logFile.mark('b');
		expect(log.warn).to.have.been.calledOnce;
		expect(log.warn).to.have.been.calledWithMatch('Failed to save device log');
	});
});
