'use strict';
const { expect, sinon } = require('../test');
const proxyquire = require('proxyquire');
const usb = require('usb').usb;
const { Device, formatPanicInfo, panicInfoReport } = require('./device');
const { config } = require('./config');
const { RunnerError } = require('./error');
const tmp = require('tmp');
describe('Device', () => {
	const fakeDeviceID = 123;
	const fakeLog = {
		error: () => {}, warn: () => {}, info: () => {}, verbose: () => {},
		debug: () => {}, silly: () => {}
	};
	let device;
	beforeEach(async () => {
		device = new Device({ id: fakeDeviceID, log: fakeLog });
	});

	afterEach(async () => {
		// sinon.restore();
	});

	describe('instantiation', () => {
		it('captures constructor args to instance properties', () => {
			expect(device._id).to.eql(fakeDeviceID);
		});
	});

	it('provides getTests()');
	it('provides initSuite()');
	it('provides startTest()');
	it('provides waitTest()');
	it('provides flash()');
	it('provides reset()');
	it('provides close()');
	it('provides setAttached()');
	it('provides setTestAppBinFile()');
	it('provides resetTestAppBinFile()');

	describe('panic info', () => {
		it('getPanicInfo() returns null when no panic data is stored', async () => {
			device._open = async () => {};
			device._usbDev = {
				sendProtobufRequest: async () => {
					throw makeRequestError(-170);
				}
			};
			expect(await device.getPanicInfo()).to.be.null;
		});
		it('getPanicInfo() returns null when the firmware does not support the request', async () => {
			device._open = async () => {};
			device._usbDev = {
				sendProtobufRequest: async () => {
					throw makeRequestError(-120);
				}
			};
			expect(await device.getPanicInfo()).to.be.null;
		});
		it('getPanicInfo() rethrows unrelated request errors', async () => {
			device._open = async () => {};
			device._usbDev = {
				sendProtobufRequest: async () => {
					throw makeRequestError(-130);
				}
			};
			try {
				await device.getPanicInfo();
				throw new Error('expected getPanicInfo() to reject');
			} catch (err) {
				expect(err.result).to.eql(-130);
			}
		});
		it('getPanicInfo() decodes the reply payload', async () => {
			device._open = async () => {};
			device._usbDev = {
				sendProtobufRequest: async () => ({
					code: 10,
					pc: 0x1234,
					lr: 0x5678,
					extra_code: 0x9a,
					text: 'assertion',
					registers: [1, 2, 3]
				})
			};
			const info = await device.getPanicInfo();
			expect(info.code).to.eql(10);
			expect(info.pc).to.eql(0x1234);
			expect(info.lr).to.eql(0x5678);
			expect(info.extraCode).to.eql(0x9a);
			expect(info.text).to.eql('assertion');
			expect(info.registers).to.eql([1, 2, 3]);
		});
		it('clearPanicInfo() swallows errors', async () => {
			device._open = async () => {};
			device._usbDev = {
				sendProtobufRequest: async () => {
					throw makeRequestError(-170);
				}
			};
			await device.clearPanicInfo();
		});
		it('fetchAndClearPanicInfo() fetches and clears on success', async () => {
			device._open = async () => {};
			const calls = [];
			device._usbDev = {
				sendProtobufRequest: async (name) => {
					calls.push(name);
					if (name === 'GetLastPanicInfoRequest') {
						return { code: 10, pc: 1, lr: 2, extra_code: 0, text: '', registers: [] };
					}
					if (name === 'GetModuleInfoRequest') {
						return { modules: [{ type: 4, hash: Buffer.alloc(32, 0xAA) }] };
					}
					return {};
				}
			};
			const info = await device.fetchAndClearPanicInfo();
			expect(info.code).to.eql(10);
			expect(calls).to.eql(['GetLastPanicInfoRequest', 'GetModuleInfoRequest', 'ClearLastPanicInfoRequest']);
			expect(device._moduleHashes[4].toString('hex')).to.eql(Buffer.alloc(32, 0xAA).toString('hex'));
		});
		it('fetchAndClearPanicInfo() tolerates a module info failure and still clears', async () => {
			device._open = async () => {};
			const calls = [];
			device._usbDev = {
				sendProtobufRequest: async (name) => {
					calls.push(name);
					if (name === 'GetLastPanicInfoRequest') {
						return { code: 10, pc: 1, lr: 2, extra_code: 0, text: '', registers: [] };
					}
					throw makeRequestError(-110); // module info request fails
				}
			};
			const info = await device.fetchAndClearPanicInfo();
			expect(info.code).to.eql(10);
			expect(calls).to.eql(['GetLastPanicInfoRequest', 'GetModuleInfoRequest', 'ClearLastPanicInfoRequest']);
			expect(device._moduleHashes).to.be.null;
		});
		it('fetchAndClearPanicInfo() returns null and does not clear when no data is stored', async () => {
			device._open = async () => {};
			const calls = [];
			device._usbDev = {
				sendProtobufRequest: async (name) => {
					calls.push(name);
					throw makeRequestError(-170);
				}
			};
			expect(await device.fetchAndClearPanicInfo()).to.be.null;
			expect(calls).to.eql(['GetLastPanicInfoRequest']);
		});
		it('flash() invalidates the cached module hashes', async () => {
			device._open = async () => {};
			device._close = async () => {};
			device._moduleHashes = { 4: Buffer.alloc(32, 0xAA) };
			device._usbDev = {
				disconnectFromCloud: async () => {},
				updateFirmware: async () => {},
				close: async () => {}
			};
			const tmpFile = tmp.fileSync();
			try {
				await device.flash(tmpFile.name);
			} finally {
				tmpFile.removeCallback();
			}
			expect(device._moduleHashes).to.be.null;
		});
	});

	it('formatPanicInfo() renders code, addresses, text and registers', () => {
		const s = formatPanicInfo({ code: 10, pc: 0x8100ab, lr: 0x80ff1234, extraCode: 0x0,
																														text: 'assert(x)', registers: [1, 2] });
		expect(s).to.eql('panic: code=10 pc=0x8100ab lr=0x80ff1234 extra=0x0 text="assert(x)" registers=[0x1, 0x2]');
	});
	it('formatPanicInfo() omits empty text and registers', () => {
		const s = formatPanicInfo({ code: 4, pc: 0, lr: 0, extraCode: 0, text: '', registers: [] });
		expect(s).to.eql('panic: code=4 pc=0x0 lr=0x0 extra=0x0');
	});
	it('formatPanicInfo() renders decoded addresses', () => {
		const info = { code: 1, pc: 0xb7496, lr: 0xb7477, extraCode: 0, text: 'HardFault', pcDecoded: 'foo at foo.cpp:12' };
		const s = formatPanicInfo(info);
		expect(s).to.eql('panic: code=1 pc=0xb7496 lr=0xb7477 extra=0x0 text="HardFault"\npc: foo at foo.cpp:12\nlr: ?');
	});
	it('checkPanicAfterTest() reports decoded addresses', async () => {
		const info = { code: 1, pc: 0xb7496, lr: 0xb7477, extraCode: 0, text: 'HardFault', registers: [] };
		device.fetchAndClearPanicInfo = sinon.stub().resolves(info);
		device.setPanicResolver({
			symbolicatePanicInfo: async (r) => ({ ...r, pcDecoded: 'foo at foo.cpp:12', lrDecoded: 'bar at bar.cpp:34' })
		});
		const err = await device.checkPanicAfterTest();
		expect(err.message).to.include('pc=0xb7496').and.to.include('\npc: foo at foo.cpp:12\nlr: bar at bar.cpp:34');
		expect(err.panicInfo.pcDecoded).to.eql('foo at foo.cpp:12');
	});
	it('checkPanicAfterTest() reports raw addresses if they cannot be decoded', async () => {
		const info = { code: 1, pc: 0xb7496, lr: 0xb7477, extraCode: 0, text: 'HardFault', registers: [] };
		device.fetchAndClearPanicInfo = sinon.stub().resolves(info);
		device.setPanicResolver({ symbolicatePanicInfo: sinon.stub().rejects(new Error('bad ELF')) });
		const err = await device.checkPanicAfterTest();
		expect(err.message).to.eql('Device panicked during test: panic: code=1 pc=0xb7496 lr=0xb7477 extra=0x0 text="HardFault"');
		expect(err.panicInfo.pc).to.eql('0xb7496');
	});
	it('panicInfoReport() returns structured info with hex string addresses', () => {
		const r = panicInfoReport({ code: 10, pc: 0x8100ab, lr: 0x80ff1234, extraCode: 0xdeadbeef,
																														text: 'assert(x)', registers: [0x20001234, 0x9] });
		expect(r.code).to.eql(10);
		expect(r.pc).to.eql('0x8100ab');
		expect(r.lr).to.eql('0x80ff1234');
		expect(r.extraCode).to.eql('0xdeadbeef');
		expect(r.text).to.eql('assert(x)');
		expect(r.registers).to.eql(['0x20001234', '0x9']);
	});
	it('panicInfoReport() tolerates missing registers', () => {
		const r = panicInfoReport({ code: 2, pc: 1, lr: 2, extraCode: 0, text: '' });
		expect(r.registers).to.eql([]);
	});
});

describe('Device USB recovery', () => {
	const fakeDeviceID = '0a10aced202194944a001c10';
	const fakePortPath = '1-1.2';
	let cycleUSBwithPortPath;
	let resetWithOpenOcd;
	let getDevices;
	let delay;
	let TestResult;
	let log;
	let device;

	beforeEach(() => {
		cycleUSBwithPortPath = sinon.stub().resolves(false);
		resetWithOpenOcd = sinon.stub().resolves(true);
		getDevices = sinon.stub().resolves([]);
		delay = sinon.stub().resolves();
		// Turns a regression that loops forever into a failure: delay() doesn't advance time
		delay.onCall(1000).rejects(new Error('Too many delays'));
		const deviceModule = proxyquire('./device', {
			'./hub-cycle': { cycleUSBwithPortPath },
			'./openocd': { resetWithOpenOcd },
			'./util': { delay },
			'particle-usb': { getDevices }
		});
		const { Device } = deviceModule;
		TestResult = deviceModule.TestResult;
		log = {
			error: sinon.stub(), warn: sinon.stub(), info: sinon.stub(), verbose: sinon.stub(),
			debug: sinon.stub(), silly: sinon.stub()
		};
		device = new Device({ id: fakeDeviceID, portPath: fakePortPath, log });
	});

	afterEach(() => {
		sinon.restore();
	});

	describe('_resetUSBConnection()', () => {
		it('cycles the hub port with uhubctl and skips OpenOCD', async () => {
			cycleUSBwithPortPath.resolves(true);
			expect(await device._resetUSBConnection('1', 'open timed out')).to.equal(true);
			expect(cycleUSBwithPortPath).to.have.been.calledOnceWith(fakePortPath);
			expect(resetWithOpenOcd).to.not.have.been.called;
			expect(log.info).to.have.been.calledWithMatch('[1] uhubctl cycled port');
		});

		it('resets through OpenOCD when uhubctl is disabled', async () => {
			expect(await device._resetUSBConnection('1', 'open timed out')).to.equal(true);
			expect(cycleUSBwithPortPath).to.have.been.calledBefore(resetWithOpenOcd);
			expect(resetWithOpenOcd).to.have.been.calledOnceWith(fakeDeviceID, log);
			expect(log.info).to.have.been.calledWithMatch('[1] OpenOCD reset device');
		});

		it('falls back to OpenOCD when uhubctl fails', async () => {
			cycleUSBwithPortPath.rejects(new Error('uhubctl failed with code 1'));
			device.setAttached(true);
			expect(await device._resetUSBConnection('2c', 'open failed')).to.equal(true);
			expect(resetWithOpenOcd).to.have.been.calledOnce;
			expect(log.error).to.have.been.calledWithMatch('uhubctl failed with code 1');
			expect(device._willDetach).to.equal(true);
		});

		it('tries the OpenOCD reset once more if it fails', async () => {
			const onReset = sinon.stub();
			device.on('reset', onReset);
			resetWithOpenOcd.onCall(0).rejects(new Error('cannot read IDR'));
			device.setAttached(true);
			expect(await device._resetUSBConnection('2c', 'open failed')).to.equal(true);
			expect(resetWithOpenOcd).to.have.been.calledTwice;
			expect(log.error).to.have.been.calledWithMatch('[2c] OpenOCD reset failed: cannot read IDR');
			expect(onReset).to.have.been.calledOnce;
			expect(device._willDetach).to.equal(true);
		});

		it('emits a reset event when the device is reset', async () => {
			const onReset = sinon.stub();
			device.on('reset', onReset);
			await device._resetUSBConnection('1', 'open timed out');
			expect(onReset).to.have.been.calledOnce;
			cycleUSBwithPortPath.resolves(true);
			await device._resetUSBConnection('1', 'open timed out');
			expect(onReset).to.have.been.calledTwice;
		});

		it('does not emit a reset event when the device cannot be reset', async () => {
			const onReset = sinon.stub();
			device.on('reset', onReset);
			resetWithOpenOcd.resolves(false);
			await device._resetUSBConnection('1', 'open timed out');
			expect(onReset).to.not.have.been.called;
		});

		it('logs the reason for the recovery', async () => {
			await device._resetUSBConnection('2a', 'device not found by portPath');
			expect(log.warn).to.have.been.calledWithMatch('device not found by portPath');
		});

		it('expects a detach when the device was attached', async () => {
			device.setAttached(true);
			await device._resetUSBConnection('1', 'open timed out');
			expect(device._willDetach).to.equal(true);
		});

		it('expects a detach after a uhubctl cycle when the device was attached', async () => {
			cycleUSBwithPortPath.resolves(true);
			device.setAttached(true);
			await device._resetUSBConnection('1', 'open timed out');
			expect(device._willDetach).to.equal(true);
		});

		it('does not expect a detach when the device was already detached', async () => {
			await device._resetUSBConnection('1', 'open timed out');
			expect(device._willDetach).to.equal(false);
		});

		it('returns false and clears willDetach when both resets are skipped', async () => {
			resetWithOpenOcd.resolves(false);
			device.setAttached(true);
			expect(await device._resetUSBConnection('2a', 'device not found by portPath')).to.equal(false);
			expect(resetWithOpenOcd).to.have.been.calledOnce;
			expect(device._willDetach).to.equal(false);
			expect(log.warn).to.have.been.calledWithMatch('[2a] USB recovery failed or disabled, cannot recover from: device not found by portPath');
		});

		it('returns false and clears willDetach when both resets fail', async () => {
			cycleUSBwithPortPath.rejects(new Error('uhubctl failed with code 1'));
			resetWithOpenOcd.rejects(new Error('reset failed'));
			device.setAttached(true);
			expect(await device._resetUSBConnection('2c', 'open failed')).to.equal(false);
			expect(resetWithOpenOcd).to.have.been.calledTwice;
			expect(device._willDetach).to.equal(false);
			expect(log.error).to.have.been.calledWithMatch('reset failed');
			expect(log.warn).to.have.been.calledWithMatch('[2c] USB recovery failed');
		});
	});

	describe('_resetUSBPort()', () => {
		let rawDev;
		let dev;

		beforeEach(() => {
			rawDev = { open: sinon.stub(), close: sinon.stub(), reset: sinon.stub().yields(undefined) };
			dev = { usbDevice: { internalObject: rawDev } };
			device.setAttached(true);
		});

		it('does not wait for a detach when the device is still there', async () => {
			const onReset = sinon.stub();
			device.on('reset', onReset);
			expect(await device._resetUSBPort(dev, '2c', 'open failed')).to.equal(true);
			sinon.assert.callOrder(rawDev.open, rawDev.reset, rawDev.close);
			expect(device._willDetach).to.equal(false);
			expect(device.takeRecoveryResets()).to.equal(1);
			expect(onReset).to.have.been.calledOnce;
			expect(log.warn).to.have.been.calledWithMatch('[2c] Resetting USB port ' + fakePortPath);
		});

		for (const name of ['LIBUSB_ERROR_NOT_FOUND', 'LIBUSB_ERROR_NO_DEVICE']) {
			it(`waits for the device to re-attach on ${name}`, async () => {
				rawDev.reset.yields(Object.assign(new Error(name), { errno: usb[name] }));
				let done = false;
				const p = device._resetUSBPort(dev, '2c', 'open failed').then(r => {
					done = true;
					return r;
				});
				await new Promise(resolve => setImmediate(resolve));
				expect(done).to.equal(false);
				expect(rawDev.close).to.have.been.calledOnce;
				device.setAttached(false);
				device.setAttached(true);
				expect(await p).to.equal(true);
				expect(device.takeRecoveryResets()).to.equal(1);
			});
		}

		it('handles a device that re-attaches before the reset completes', async () => {
			rawDev.reset.callsFake(cb => {
				device.setAttached(false);
				device.setAttached(true);
				cb(Object.assign(new Error('LIBUSB_ERROR_NOT_FOUND'), { errno: usb.LIBUSB_ERROR_NOT_FOUND }));
			});
			expect(await device._resetUSBPort(dev, '2c', 'open failed')).to.equal(true);
		});

		it('returns false when the device does not re-attach', async () => {
			const clock = sinon.useFakeTimers();
			rawDev.reset.yields(Object.assign(new Error('LIBUSB_ERROR_NOT_FOUND'), { errno: usb.LIBUSB_ERROR_NOT_FOUND }));
			const p = device._resetUSBPort(dev, '2c', 'open failed');
			await clock.tickAsync(20000);
			expect(await p).to.equal(false);
			expect(device._willDetach).to.equal(false);
			expect(device.takeRecoveryResets()).to.equal(0);
		});

		it('returns false when the port cannot be reset', async () => {
			rawDev.reset.yields(Object.assign(new Error('LIBUSB_ERROR_OTHER'), { errno: usb.LIBUSB_ERROR_OTHER }));
			expect(await device._resetUSBPort(dev, '2c', 'open failed')).to.equal(false);
			expect(rawDev.close).to.have.been.calledOnce;
			expect(device._willDetach).to.equal(false);
			expect(device.takeRecoveryResets()).to.equal(0);
			expect(log.error).to.have.been.calledWithMatch('LIBUSB_ERROR_OTHER');
		});

		it('returns false when the device cannot be opened for the reset', async () => {
			rawDev.open.throws(new Error('LIBUSB_ERROR_ACCESS'));
			expect(await device._resetUSBPort(dev, '2c', 'open failed')).to.equal(false);
			expect(rawDev.reset).to.not.have.been.called;
			expect(device._willDetach).to.equal(false);
			expect(device.takeRecoveryResets()).to.equal(0);
		});
	});

	describe('_waitForReattach()', () => {
		it('resolves true right away when the device is attached', async () => {
			device.setAttached(true);
			expect(await device._waitForReattach(1000)).to.equal(true);
		});

		it('resolves true once the device detaches and re-attaches after a reset', async () => {
			device.setAttached(true);
			await device._resetUSBConnection('2a', 'device not found by portPath');
			const p = device._waitForReattach(1000);
			device.setAttached(false);
			device.setAttached(true);
			expect(await p).to.equal(true);
			expect(device._willDetach).to.equal(false);
		});

		it('resolves true once a detached device attaches', async () => {
			const p = device._waitForReattach(1000);
			device.setAttached(true);
			expect(await p).to.equal(true);
		});

		it('resolves false and clears willDetach when the device never detaches', async () => {
			const clock = sinon.useFakeTimers();
			device.setAttached(true);
			await device._resetUSBConnection('2a', 'device not found by portPath');
			const p = device._waitForReattach(20000);
			await clock.tickAsync(20000);
			expect(await p).to.equal(false);
			expect(device._willDetach).to.equal(false);
			expect(device.listenerCount('_attached')).to.equal(0);
		});

		it('resolves false when a detached device never attaches', async () => {
			const clock = sinon.useFakeTimers();
			const p = device._waitForReattach(20000);
			await clock.tickAsync(20000);
			expect(await p).to.equal(false);
			expect(device.listenerCount('_attached')).to.equal(0);
		});
	});

	describe('_open()', () => {
		const OPEN_ATTEMPTS = 4; // DEVICE_OPEN_RETRIES + 1
		let rawDev;
		let usbDev;

		beforeEach(() => {
			rawDev = {
				busNumber: 1,
				portNumbers: [1, 2],
				open: sinon.stub(),
				close: sinon.stub(),
				reset: sinon.stub().yields(Object.assign(new Error('LIBUSB_ERROR_OTHER'), { errno: usb.LIBUSB_ERROR_OTHER }))
			};
			usbDev = {
				usbDevice: { internalObject: rawDev },
				isOpen: true,
				open: sinon.stub().resolves(),
				close: sinon.stub().resolves()
			};
			resetWithOpenOcd.callsFake(async () => {
				device.setAttached(false);
				device.setAttached(true);
				return true;
			});
			device.setAttached(true);
		});

		it('retries a device that is not found without resetting it', async () => {
			getDevices.onCall(OPEN_ATTEMPTS - 1).resolves([usbDev]);
			await device._open();
			expect(device._usbDev).to.equal(usbDev);
			expect(getDevices).to.have.callCount(OPEN_ATTEMPTS);
			expect(rawDev.reset).to.not.have.been.called;
			expect(cycleUSBwithPortPath).to.not.have.been.called;
			expect(resetWithOpenOcd).to.not.have.been.called;
		});

		it('retries a device that fails to open without resetting it', async () => {
			getDevices.resolves([usbDev]);
			for (let i = 0; i < OPEN_ATTEMPTS - 1; ++i) {
				usbDev.open.onCall(i).rejects(new Error('LIBUSB_ERROR_NO_DEVICE'));
			}
			await device._open();
			expect(device._usbDev).to.equal(usbDev);
			expect(usbDev.close).to.have.callCount(OPEN_ATTEMPTS - 1);
			expect(rawDev.reset).to.not.have.been.called;
			expect(resetWithOpenOcd).to.not.have.been.called;
		});

		it('resets a device that is not found once the retries are used up', async () => {
			getDevices.onCall(OPEN_ATTEMPTS).resolves([usbDev]);
			let attemptsBeforeReset = 0;
			resetWithOpenOcd.callsFake(async () => {
				attemptsBeforeReset = getDevices.callCount;
				device.setAttached(false);
				device.setAttached(true);
				return true;
			});
			await device._open();
			expect(device._usbDev).to.equal(usbDev);
			expect(resetWithOpenOcd).to.have.been.calledOnce;
			expect(attemptsBeforeReset).to.equal(OPEN_ATTEMPTS);
			expect(log.warn).to.have.been.calledWithMatch('[2a] Attempting USB recovery');
		});

		it('resets a device that fails to open once the retries are used up', async () => {
			getDevices.resolves([usbDev]);
			for (let i = 0; i < OPEN_ATTEMPTS; ++i) {
				usbDev.open.onCall(i).rejects(new Error('LIBUSB_ERROR_NO_DEVICE'));
			}
			await device._open();
			expect(device._usbDev).to.equal(usbDev);
			expect(resetWithOpenOcd).to.have.been.calledOnce;
			expect(rawDev.reset).to.not.have.been.called;
			expect(log.warn).to.have.been.calledWithMatch('[2c] Attempting USB recovery for device ' + fakeDeviceID +
				': LIBUSB_ERROR_NO_DEVICE');
		});

		it('resets the USB port when the device does not re-attach after OpenOCD', async () => {
			const clock = sinon.useFakeTimers();
			getDevices.resolves([usbDev]);
			for (let i = 0; i < OPEN_ATTEMPTS; ++i) {
				usbDev.open.onCall(i).rejects(new Error('Unable to get string descriptor at index 3'));
			}
			resetWithOpenOcd.resolves(true);
			rawDev.reset.yields(undefined);
			const p = device._open();
			await clock.tickAsync(19000);
			expect(resetWithOpenOcd).to.have.been.calledOnce;
			expect(rawDev.reset).to.not.have.been.called;
			await clock.tickAsync(1000);
			await p;
			expect(device._usbDev).to.equal(usbDev);
			expect(rawDev.reset).to.have.been.calledOnce;
			expect(resetWithOpenOcd).to.have.been.calledOnce;
		});

		it('resets the USB port when opening the device takes too long and it does not re-attach', async () => {
			const clock = sinon.useFakeTimers();
			getDevices.resolves([usbDev]);
			usbDev.open.onCall(0).callsFake(async () => {
				await new Promise(resolve => setTimeout(resolve, 90000));
				throw new Error('Unable to get string descriptor at index 3');
			});
			resetWithOpenOcd.resolves(true);
			rawDev.reset.yields(undefined);
			const p = device._open();
			await clock.tickAsync(110000);
			await p;
			expect(device._usbDev).to.equal(usbDev);
			expect(log.warn).to.have.been.calledWithMatch('[1] Attempting USB recovery');
			expect(resetWithOpenOcd).to.have.been.calledOnce;
			expect(rawDev.reset).to.have.been.calledOnce;
		});

		it('does not reset the USB port when the device cannot be reset', async () => {
			getDevices.resolves([usbDev]);
			usbDev.open.rejects(new Error('Unable to get string descriptor at index 3'));
			resetWithOpenOcd.resolves(false);
			await expect(device._open()).to.be.rejectedWith('Unable to get string descriptor at index 3');
			expect(usbDev.open).to.have.callCount(OPEN_ATTEMPTS);
			expect(rawDev.reset).to.not.have.been.called;
		});

		it('does not reset the USB port when the device detaches and does not come back', async () => {
			const clock = sinon.useFakeTimers();
			getDevices.resolves([usbDev]);
			usbDev.open.rejects(new Error('Unable to get string descriptor at index 3'));
			resetWithOpenOcd.onCall(0).callsFake(async () => {
				device.setAttached(false);
				return true;
			});
			resetWithOpenOcd.resolves(false);
			const p = expect(device._open()).to.be.rejectedWith('Timeout while opening the device');
			await clock.tickAsync(10 * 60 * 1000);
			await p;
			expect(rawDev.reset).to.not.have.been.called;
		});

		it('waits after the device re-attaches before opening it once it was reset', async () => {
			const events = [];
			delay.callsFake(async () => {
				events.push('delay');
			});
			getDevices.callsFake(async () => {
				events.push('open');
				return events.includes('reset') ? [usbDev] : [];
			});
			resetWithOpenOcd.callsFake(async () => {
				events.push('reset');
				device.setAttached(false);
				device.setAttached(true);
				return true;
			});
			await device._open();
			expect(device._usbDev).to.equal(usbDev);
			expect(events.slice(events.indexOf('reset'))).to.deep.equal(['reset', 'delay', 'open']);
		});

		it('resets the device only once', async () => {
			await expect(device._open()).to.be.rejectedWith('Device not found');
			expect(resetWithOpenOcd).to.have.been.calledOnce;
		});

		it('gives up after the retries when the device cannot be reset', async () => {
			resetWithOpenOcd.resolves(false);
			await expect(device._open()).to.be.rejectedWith('Device not found');
			expect(resetWithOpenOcd).to.have.been.calledOnce;
			expect(getDevices).to.have.callCount(OPEN_ATTEMPTS);
			expect(device.takeRecoveryResets()).to.equal(0);
		});

		it('waits for a device that keeps re-enumerating without resetting it', async () => {
			const reenumerations = OPEN_ATTEMPTS * 3;
			for (let i = 0; i < reenumerations; ++i) {
				getDevices.onCall(i).callsFake(async () => {
					device.setAttached(false);
					setImmediate(() => device.setAttached(true));
					return [];
				});
			}
			getDevices.onCall(reenumerations).resolves([usbDev]);
			await device._open();
			expect(device._usbDev).to.equal(usbDev);
			expect(getDevices).to.have.callCount(reenumerations + 1);
			expect(resetWithOpenOcd).to.not.have.been.called;
			expect(device.takeRecoveryResets()).to.equal(0);
		});

		it('waits for a device that detaches after failing to open without resetting it', async () => {
			getDevices.resolves([usbDev]);
			for (let i = 0; i < OPEN_ATTEMPTS * 2; ++i) {
				usbDev.open.onCall(i).callsFake(async () => {
					device.setAttached(false);
					setImmediate(() => device.setAttached(true));
					throw new Error('LIBUSB_ERROR_NO_DEVICE');
				});
			}
			await device._open();
			expect(device._usbDev).to.equal(usbDev);
			expect(resetWithOpenOcd).to.not.have.been.called;
		});

		it('waits for a device that detaches and re-attaches between attempts without resetting it', async () => {
			for (let i = 0; i < OPEN_ATTEMPTS * 3; ++i) {
				getDevices.onCall(i).callsFake(async () => {
					device.setAttached(false);
					device.setAttached(true);
					return [];
				});
			}
			getDevices.onCall(OPEN_ATTEMPTS * 3).resolves([usbDev]);
			await device._open();
			expect(device._usbDev).to.equal(usbDev);
			expect(resetWithOpenOcd).to.not.have.been.called;
		});

		it('does not keep a device that detached while it was being opened', async () => {
			getDevices.resolves([usbDev]);
			usbDev.open.onCall(0).callsFake(async () => {
				device.setAttached(false);
				device.setAttached(true);
			});
			await device._open();
			expect(device._usbDev).to.equal(usbDev);
			expect(usbDev.open).to.have.been.calledTwice;
			expect(usbDev.close).to.have.been.calledOnce;
			expect(resetWithOpenOcd).to.not.have.been.called;
		});

		it('resets a device that keeps re-attaching once the open times out', async () => {
			const clock = sinon.useFakeTimers({ toFake: ['Date'] });
			getDevices.callsFake(async () => {
				clock.tick(10000);
				device.setAttached(false);
				setImmediate(() => device.setAttached(true));
				return [];
			});
			await expect(device._open()).to.be.rejectedWith('Timeout while opening the device');
			expect(resetWithOpenOcd).to.have.been.calledOnce;
			expect(log.warn).to.have.been.calledWithMatch('[1] Attempting USB recovery');
		});

		it('resets an attached device that fails to open until the open times out', async () => {
			const clock = sinon.useFakeTimers({ toFake: ['Date'] });
			getDevices.callsFake(async () => {
				clock.tick(100000);
				return [];
			});
			await expect(device._open()).to.be.rejectedWith('Timeout while opening the device');
			expect(resetWithOpenOcd).to.have.been.calledOnce;
			expect(log.warn).to.have.been.calledWithMatch('[1] Attempting USB recovery');
		});

		it('does not reset a device that attaches right before the open times out', async () => {
			const clock = sinon.useFakeTimers({ toFake: ['Date'] });
			device.setAttached(false);
			delay.callsFake(async () => {
				clock.tick(1000);
			});
			setImmediate(() => {
				clock.tick(89500);
				device.setAttached(true);
			});
			await expect(device._open()).to.be.rejectedWith('Timeout while opening the device');
			expect(getDevices).to.not.have.been.called;
			expect(resetWithOpenOcd).to.not.have.been.called;
		});

		it('opens an attached device that does not detach as expected without resetting it', async () => {
			const clock = sinon.useFakeTimers();
			const oldUsbDev = { isOpen: true, close: sinon.stub().resolves() };
			device._usbDev = oldUsbDev;
			device.setWillDetach(true);
			getDevices.resolves([usbDev]);
			const p = device._open();
			await clock.tickAsync(89999);
			expect(getDevices).to.not.have.been.called;
			await clock.tickAsync(1);
			await p;
			expect(oldUsbDev.close).to.have.been.calledOnce;
			expect(device._usbDev).to.equal(usbDev);
			expect(device._willDetach).to.equal(false);
			expect(cycleUSBwithPortPath).to.not.have.been.called;
			expect(resetWithOpenOcd).to.not.have.been.called;
			expect(device.takeRecoveryResets()).to.equal(0);
		});

		it('waits for a device that re-enumerates once its old handle is closed without resetting it', async () => {
			const clock = sinon.useFakeTimers();
			device._usbDev = {
				isOpen: true,
				close: async () => {
					device.setAttached(false);
					setTimeout(() => device.setAttached(true), 5000);
				}
			};
			device.setWillDetach(true);
			getDevices.resolves([usbDev]);
			const p = device._open();
			await clock.tickAsync(95000);
			await p;
			expect(device._usbDev).to.equal(usbDev);
			expect(resetWithOpenOcd).to.not.have.been.called;
		});

		it('resets an attached device that does not detach as expected and fails to open', async () => {
			const clock = sinon.useFakeTimers();
			device.setWillDetach(true);
			getDevices.onCall(OPEN_ATTEMPTS).resolves([usbDev]);
			const p = device._open();
			await clock.tickAsync(90000);
			await p;
			expect(device._usbDev).to.equal(usbDev);
			expect(resetWithOpenOcd).to.have.been.calledOnce;
			expect(device.takeRecoveryResets()).to.equal(1);
		});

		it('resets a detached device that does not attach', async () => {
			const clock = sinon.useFakeTimers();
			device.setAttached(false);
			getDevices.resolves([usbDev]);
			const p = device._open();
			await clock.tickAsync(90000);
			await p;
			expect(device._usbDev).to.equal(usbDev);
			expect(resetWithOpenOcd).to.have.been.calledOnce;
		});

		it('counts recovery resets until they are taken', async () => {
			getDevices.onCall(OPEN_ATTEMPTS).resolves([usbDev]);
			await device._open();
			expect(device.takeRecoveryResets()).to.equal(1);
			expect(device.takeRecoveryResets()).to.equal(0);
		});
	});

	describe('_request()', () => {
		const RESET_PENDING = 6;

		beforeEach(() => {
			device._open = sinon.stub().resolves();
			device._close = sinon.stub().resolves();
			device.setAttached(true);
		});

		it('expects a detach when the device replies that it will reset', async () => {
			device._usbDev = { sendControlRequest: sinon.stub().resolves({ result: RESET_PENDING }) };
			await device._request({ c: 'r' });
			expect(device._willDetach).to.equal(true);
			expect(device._close).to.have.been.calledOnce;
		});

		it('does not expect a detach when the device detached before replying', async () => {
			device._usbDev = {
				sendControlRequest: sinon.stub().callsFake(async () => {
					device.setAttached(false);
					return { result: RESET_PENDING };
				})
			};
			await device._request({ c: 'r' });
			expect(device._willDetach).to.equal(false);
			expect(device._close).to.have.been.calledOnce;
		});
	});

	describe('waitTest()', () => {
		const RESET_PENDING_MAILBOX = 1;
		const STATUS_WAITING = 5;

		function stubExpectedResetTest({ recoveryReset, mailboxId, status = STATUS_WAITING }) {
			let mailboxRead = false;
			device._request = sinon.stub().callsFake(async (req) => {
				switch (req.c) {
					case 'M': {
						const data = mailboxRead ? null : { t: RESET_PENDING_MAILBOX, id: mailboxId };
						mailboxRead = true;
						return { data };
					}
					case 's': {
						if (recoveryReset) {
							await device._resetUSBConnection('1', 'Timeout while opening the device');
						}
						return { result: status };
					}
					case 'L': {
						return { data: 'device log' };
					}
				}
				throw new Error(`Unexpected request: ${req.c}`);
			});
			device.close = sinon.stub().resolves();
			device.fetchAndClearPanicInfo = sinon.stub().resolves(null);
		}

		it('expects a detach after a reset notification', async () => {
			stubExpectedResetTest({ recoveryReset: false });
			let willDetach = null;
			device.close.callsFake(async () => {
				willDetach = willDetach === null ? device._willDetach : willDetach;
			});
			await device.waitTest();
			expect(willDetach).to.equal(true);
		});

		it('does not expect a detach when the device detached while acknowledging a reset notification', async () => {
			stubExpectedResetTest({ recoveryReset: false, mailboxId: 1 });
			device.ackMailbox = sinon.stub().callsFake(async () => {
				device.setAttached(false);
			});
			let willDetach = null;
			device.close.callsFake(async () => {
				willDetach = willDetach === null ? device._willDetach : willDetach;
			});
			device.setAttached(true);
			await device.waitTest();
			expect(device.ackMailbox).to.have.been.calledOnceWith(1);
			expect(willDetach).to.equal(false);
		});

		describe('when a test expects safe mode', () => {
			const SAFE_MODE_PENDING_MAILBOX = 3;
			let inSafeMode;

			beforeEach(() => {
				inSafeMode = sinon.stub();
				let mailboxRead = false;
				device._request = sinon.stub().callsFake(async (req) => {
					if (req.c === 'M') {
						const data = mailboxRead ? null : { t: SAFE_MODE_PENDING_MAILBOX };
						mailboxRead = true;
						return { data };
					}
					if (await inSafeMode()) {
						throw new RunnerError('Runner command failed, code: -120', -120);
					}
					return { result: STATUS_WAITING };
				});
				device.close = sinon.stub().resolves();
				device.fetchAndClearPanicInfo = sinon.stub().resolves(null);
			});

			it('waits until the device leaves safe mode', async () => {
				inSafeMode.resolves(true);
				inSafeMode.onCall(3).resolves(false);
				const r = await device.waitTest();
				expect(r.result).to.equal(TestResult.PASSED);
				expect(inSafeMode.callCount).to.equal(4);
			});

			it('reports a timeout if the device stays in safe mode', async () => {
				inSafeMode.callsFake(async () => {
					await new Promise((resolve) => setTimeout(resolve, 30));
					return true;
				});
				await expect(device.waitTest({ timeout: 20 })).to.be.rejectedWith('Test timeout: device is still in safe mode');
			});

			it('reports safe mode if the test times out between status requests', async () => {
				inSafeMode.resolves(true);
				await expect(device.waitTest({ timeout: 20 })).to.be.rejectedWith('Test timeout: device is still in safe mode');
			});
		});

		it('takes recovery resets when waiting for the test fails', async () => {
			stubExpectedResetTest({ recoveryReset: true, status: 99 });
			await expect(device.waitTest()).to.be.rejectedWith('Unexpected test status: 99');
			expect(device.takeRecoveryResets()).to.equal(0);
		});

		it('passes a test that expected a reset', async () => {
			stubExpectedResetTest({ recoveryReset: false });
			const r = await device.waitTest();
			expect(r.result).to.equal(TestResult.PASSED);
		});

		it('fails a test that expected a reset when the device was reset by USB recovery', async () => {
			stubExpectedResetTest({ recoveryReset: true });
			const r = await device.waitTest();
			expect(r.result).to.equal(TestResult.FAILED);
			expect(r.log).to.equal('Device was reset by USB recovery during the test\ndevice log');
			expect(device.takeRecoveryResets()).to.equal(0);
		});
	});
});

describe('Device log', () => {
	const STATUS_PASSED = 1;
	const STATUS_RUNNING = 4;
	const MAX_REPLY_SIZE = 4096;
	let device;
	let requests;
	let logData;

	beforeEach(async () => {
		const log = { debug: sinon.stub(), info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), verbose: sinon.stub() };
		device = new Device({ id: 'abc', name: 'dev', platform: 'boron', portPath: '1-1', log });
		device._open = sinon.stub().resolves();
		device._close = sinon.stub().resolves();
		device.fetchAndClearPanicInfo = sinon.stub().resolves(null);
		device.setAttached(true);
		requests = [];
		logData = [];
		device._usbDev = {
			isOpen: true,
			sendControlRequest: sinon.stub().callsFake(async (type, data) => {
				const req = JSON.parse(data);
				requests.push(req);
				return (req.c === 'd') ? { result: 0, data: logData.shift() } : { result: 0 };
			})
		};
	});

	afterEach(() => {
		device.stopDeviceLog();
		sinon.restore();
	});

	it('is only enabled when requested', async () => {
		await device.initSuite({});
		await device.readDeviceLog();
		expect(requests).to.deep.equal([{ c: 'i' }]);
		await device.initSuite({ deviceLog: true });
		await device.readDeviceLog();
		expect(requests.slice(1)).to.deep.equal([{ c: 'i', l: 1 }, { c: 'd' }]);
	});

	it('is configured with the level, filters and buffer size', async () => {
		config.set('deviceLogLevel', 'warn');
		config.set('deviceLogFilter', 'ncp.at=all,comm=info');
		config.set('deviceLogBufferSize', 64);
		try {
			await device.initSuite({ deviceLog: true });
			await device.initSuite({});
		} finally {
			config.reset('deviceLogLevel');
			config.reset('deviceLogFilter');
			config.reset('deviceLogBufferSize');
		}
		expect(requests).to.deep.equal([{ c: 'i', l: 40, f: 'ncp.at=1,comm=30', s: 65536 }, { c: 'i' }]);
	});

	it('reads until the device has no more data', async () => {
		await device.initSuite({ deviceLog: true });
		logData = ['a'.repeat(MAX_REPLY_SIZE), 'b'.repeat(MAX_REPLY_SIZE), 'c'];
		await device.readDeviceLog();
		expect(device.takeDeviceLog()).to.equal('a'.repeat(MAX_REPLY_SIZE) + 'b'.repeat(MAX_REPLY_SIZE) + 'c');
		expect(device.takeDeviceLog()).to.equal('');
	});

	it('limits the amount of data read at once unless all data is requested', async () => {
		await device.initSuite({ deviceLog: true });
		logData = Array(70).fill('a'.repeat(MAX_REPLY_SIZE));
		await device.readDeviceLog();
		expect(device.takeDeviceLog()).to.have.length(16 * MAX_REPLY_SIZE);
		await Promise.all([device.readDeviceLog(), device.readDeviceLog({ all: true })]);
		expect(device.takeDeviceLog()).to.have.length(54 * MAX_REPLY_SIZE);
	});

	it('takes multibyte characters into account', async () => {
		await device.initSuite({ deviceLog: true });
		logData = ['\u00e9'.repeat(MAX_REPLY_SIZE / 2), 'b'];
		await device.readDeviceLog();
		expect(device.takeDeviceLog()).to.have.length(MAX_REPLY_SIZE / 2 + 1);
	});

	it('does not run concurrent reads', async () => {
		await device.initSuite({ deviceLog: true });
		logData = ['a', 'b'];
		await Promise.all([device.readDeviceLog(), device.readDeviceLog()]);
		expect(device.takeDeviceLog()).to.equal('a');
	});

	it('does not reject when the log cannot be read', async () => {
		await device.initSuite({ deviceLog: true });
		device._usbDev.sendControlRequest.resolves({ result: -120 });
		await device.readDeviceLog();
		expect(device.takeDeviceLog()).to.equal('');
	});

	it('marks the place where the log could not be read', async () => {
		await device.initSuite({ deviceLog: true });
		logData = ['a', 'b'];
		await device.readDeviceLog();
		const send = device._usbDev.sendControlRequest;
		device._usbDev.sendControlRequest = sinon.stub().rejects(new Error('USB error'));
		await device.readDeviceLog();
		await device.readDeviceLog();
		device._usbDev.sendControlRequest = send;
		await device.readDeviceLog();
		expect(device.takeDeviceLog()).to.equal('a\r\n[failed to read the log, some output may be missing]\r\nb');
	});

	it('checks for the reply frequently', async () => {
		await device.initSuite({ deviceLog: true });
		await device.readDeviceLog();
		const { pollingPolicy } = device._usbDev.sendControlRequest.lastCall.args[2];
		expect(pollingPolicy(0)).to.equal(5);
	});

	it('separates the output of a new test from the earlier output', async () => {
		await device.initSuite({ deviceLog: true });
		logData = ['old', 'boot\r\n', 'new'];
		await device.readDeviceLog();
		await device.startTestLog();
		await device.readDeviceLog();
		expect(device.takeDeviceLog()).to.equal('boot\r\n[test started]\r\nnew');
	});

	it('is not marked at the start of a test if there is no earlier output', async () => {
		await device.startTestLog();
		await device.initSuite({ deviceLog: true });
		await device.startTestLog();
		expect(device.takeDeviceLog()).to.equal('');
	});

	it('is available until the next test once stopped', async () => {
		expect(device.deviceLogAvailable).to.equal(false);
		await device.initSuite({ deviceLog: true });
		device.stopDeviceLog();
		expect(device.deviceLogAvailable).to.equal(true);
		await device.startTestLog();
		expect(device.deviceLogAvailable).to.equal(false);
	});

	for (const [result, reason] of [[-210, 'its buffer is too large'], [-120, 'the test application does not support it']]) {
		it(`warns once if the device replies with ${result}`, async () => {
			await device.initSuite({ deviceLog: true });
			expect(device.deviceLogAvailable).to.equal(true);
			device._usbDev.sendControlRequest.resolves({ result });
			await device.readDeviceLog();
			await device.readDeviceLog();
			expect(device._log.warn).to.have.been.calledOnce;
			expect(device._log.warn).to.have.been.calledWithMatch(reason);
			expect(device.deviceLogAvailable).to.equal(false);
		});
	}

	it('does not access a device that is detached or about to detach', async () => {
		await device.initSuite({ deviceLog: true });
		device._open.resetHistory();
		device.setWillDetach(true);
		await device.readDeviceLog();
		device.setAttached(false);
		await device.readDeviceLog();
		expect(device._open).to.not.have.been.called;
	});

	it('is saved to a file together with the state changes of the device', async () => {
		const file = { write: sinon.stub(), mark: sinon.stub() };
		device.setDeviceLogFile(file);
		await device.initSuite({ deviceLog: true });
		logData = ['a', 'b'];
		await device.readDeviceLog();
		await device.startTestLog();
		expect(file.write.args).to.deep.equal([['a'], ['b']]);
		device._usbDev.sendControlRequest = sinon.stub().rejects(new Error('USB error'));
		await device.readDeviceLog();
		device._usbDev.reset = sinon.stub().resolves();
		await device.reset();
		device.setAttached(false);
		device.setAttached(true);
		device.setDeviceLogFile(null);
		device.setAttached(false);
		expect(file.mark.args).to.deep.equal([['[failed to read the log, some output may be missing]'], ['resetting device'],
			['device detached'], ['device attached']]);
	});

	it('is read while waiting for a test, before a mailbox message is acknowledged', async () => {
		await device.initSuite({ deviceLog: true });
		requests = [];
		const statuses = [STATUS_RUNNING, STATUS_PASSED];
		const mailbox = [{ t: 2, id: 1 }];
		logData = ['a', 'b'];
		device._usbDev.sendControlRequest.callsFake(async (type, data) => {
			const req = JSON.parse(data);
			requests.push(req.c);
			switch (req.c) {
				case 'd': return { result: 0, data: logData.shift() };
				case 's': return { result: statuses.shift() };
				case 'M': return { result: 0, data: mailbox.length ? JSON.stringify(mailbox.shift()) : undefined };
				default: return { result: 0 };
			}
		});
		await device.waitTest();
		expect(requests.slice(0, 7)).to.deep.equal(['M', 'd', 'A', 's', 'M', 'd', 's']);
		expect(device.takeDeviceLog()).to.equal('ab');
	});

	describe('polling', () => {
		let clock;

		beforeEach(async () => {
			await device.initSuite({ deviceLog: true });
			requests = [];
			clock = sinon.useFakeTimers();
		});

		it('reads the log periodically until stopped', async () => {
			logData = ['a', 'b', 'c'];
			device.startDeviceLogPolling();
			await clock.tickAsync(2000);
			device.stopDeviceLogPolling();
			await clock.tickAsync(2000);
			expect(device.takeDeviceLog()).to.equal('ab');
		});

		it('does not open the device', async () => {
			device._usbDev.isOpen = false;
			device.startDeviceLogPolling();
			await clock.tickAsync(2000);
			expect(requests).to.deep.equal([]);
		});

		it('does not reopen a device that has re-attached', async () => {
			device.setAttached(false);
			device.setAttached(true);
			device._open.resetHistory();
			device.startDeviceLogPolling();
			await clock.tickAsync(2000);
			expect(device._open).to.not.have.been.called;
			expect(requests).to.deep.equal([]);
		});

		it('stops reading when the device re-attaches between requests', async () => {
			device._usbDev.sendControlRequest.callsFake(async (type, data) => {
				requests.push(JSON.parse(data));
				device.setAttached(false);
				device.setAttached(true);
				return { result: 0, data: 'a'.repeat(MAX_REPLY_SIZE) };
			});
			device.startDeviceLogPolling();
			await clock.tickAsync(2000);
			expect(requests).to.deep.equal([{ c: 'd' }]);
		});

		it('stops when the test starts using the device', async () => {
			device.startDeviceLogPolling();
			await device.getUsbDevice();
			await clock.tickAsync(2000);
			expect(requests).to.deep.equal([]);
		});

		it('is paused until resumed', async () => {
			logData = ['a', 'b'];
			device.startDeviceLogPolling();
			await clock.tickAsync(1000);
			await device.pauseDeviceLog();
			device.startDeviceLogPolling();
			await device.readDeviceLog();
			await clock.tickAsync(5000);
			expect(requests).to.deep.equal([{ c: 'd' }]);
			device.resumeDeviceLog();
			await clock.tickAsync(1000);
			expect(requests).to.deep.equal([{ c: 'd' }, { c: 'd' }]);
			expect(device.takeDeviceLog()).to.equal('ab');
		});

		it('is paused after the pending read completes', async () => {
			let reply;
			device._usbDev.sendControlRequest.callsFake(() => new Promise(resolve => {
				reply = resolve;
			}));
			device.startDeviceLogPolling();
			await clock.tickAsync(1000);
			let paused = false;
			const p = device.pauseDeviceLog().then(() => {
				paused = true;
			});
			await clock.tickAsync(1000);
			expect(paused).to.equal(false);
			reply({ result: 0, data: 'a' });
			await p;
			expect(device.takeDeviceLog()).to.equal('a');
		});

		it('stays paused for the next test', async () => {
			expect(device.deviceLogAvailable).to.equal(true);
			await device.pauseDeviceLog();
			await device.startTestLog();
			device.startDeviceLogPolling();
			await clock.tickAsync(1000);
			expect(requests).to.deep.equal([]);
			expect(device.deviceLogPaused).to.equal(true);
			expect(device.deviceLogAvailable).to.equal(false);
		});

		it('does not start if the log is not enabled', async () => {
			device.stopDeviceLog();
			device.startDeviceLogPolling();
			await clock.tickAsync(2000);
			expect(requests).to.deep.equal([]);
		});
	});
});

// particle-usb RequestError shape (see particle-usb/src/error.js): an Error with a `result` property
function makeRequestError(result) {
	const err = new Error(`Request failed with result ${result}`);
	err.result = result;
	return err;
}
