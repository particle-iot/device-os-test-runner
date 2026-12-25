'use strict';
const { platformForId, isKnownPlatformId } = require('./platform');
const { delay } = require('./util');
const { config } = require('./config');
const { resetWithOpenOcd } = require('./openocd');
const { RunnerError, InternalError } = require('./error');

const particleUsb = require('particle-usb');
const usb = require('usb').usb;

const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');

const { cycleUSBwithPortPath } = require('./hub-cycle');
const { DeviceLogLevel, encodeDeviceLogFilter } = require('./device-log');

const DEVICE_OPEN_TIMEOUT = 90000;
const DEVICE_RECOVERY_ATTACH_TIMEOUT = 20000;
const DEVICE_OPEN_RETRIES = 3;
const DEVICE_OPEN_MIN_RETRY_DELAY = 300;
const DEVICE_OPEN_MAX_RETRY_DELAY = 1000;
const DEVICE_DELAY_AFTER_ATTACH = 1000;
const DEVICE_RESET_TIMEOUT = 10000;
const DEVICE_FLASH_TIMEOUT = 10 * 60 * 1000;
const DEFAULT_TEST_TIMEOUT = 20 * 60 * 1000; // Longer than HAL_PLATFORM_CELLULAR_CONN_TIMEOUT
const DEFAULT_REQUEST_TIMEOUT = 60000;
const TEST_REQUEST_TYPE = 10; // ctrl_request_type::CTRL_REQUEST_APP_CUSTOM
const RESULT_NOT_FOUND = -170; // system error: NOT_FOUND
const RESULT_NOT_SUPPORTED = -120; // system error: NOT_SUPPORTED
const RESULT_INVALID_STATE = -210; // system error: INVALID_STATE
const PANIC_REQUEST_TIMEOUT = 10000;
const OPENOCD_RESET_ATTEMPTS = 2;
const DEVICE_LOG_POLLING_INTERVAL = 1000;
const DEVICE_LOG_MAX_REPLY_SIZE = 4096;
const DEVICE_LOG_MAX_READS = 16;
const DEVICE_LOG_MAX_READ_TIME = 60000;
const DEVICE_LOG_READ_ERROR_MARK = '[failed to read the log, some output may be missing]';
const DEVICE_LOG_TEST_STARTED_MARK = '[test started]';

// Result codes reported by the unit test library
const RequestResult = {
	STATUS_PASSED: 1,
	STATUS_FAILED: 2,
	STATUS_SKIPPED: 3,
	STATUS_RUNNING: 4,
	STATUS_WAITING: 5,
	RESET_PENDING: 6,
	// NOTE: We should probably have some common shared system_error.h definitions
	// between JS and Device OS side in some form
	NOT_SUPPORTED: -120
};

const TestResult = {
	PASSED: Symbol('passed'),
	FAILED: Symbol('failed'),
	SKIPPED: Symbol('skipped')
};

const MailboxTypes = {
	RESET_PENDING: 1,
	DATA: 2,
	SAFE_MODE_PENDING: 3,
	PANIC_PENDING: 4
};

function formatPanicInfo(info) {
	let s = `panic: code=${info.code} pc=0x${(info.pc >>> 0).toString(16)} lr=0x${(info.lr >>> 0).toString(16)}` +
		` extra=0x${(info.extraCode >>> 0).toString(16)}`;
	if (info.text) {
		s += ` text="${info.text}"`;
	}
	if (info.registers && info.registers.length) {
		s += ` registers=[${info.registers.map(r => '0x' + (r >>> 0).toString(16)).join(', ')}]`;
	}
	if (info.pcDecoded || info.lrDecoded) {
		s += `\npc: ${info.pcDecoded || '?'}\nlr: ${info.lrDecoded || '?'}`;
	}
	return s;
}

// Structured panic info for test reports: addresses as hex strings for direct use with addr2line/gdb
function panicInfoReport(info) {
	return {
		code: info.code,
		pc: `0x${(info.pc >>> 0).toString(16)}`,
		lr: `0x${(info.lr >>> 0).toString(16)}`,
		extraCode: `0x${(info.extraCode >>> 0).toString(16)}`,
		text: info.text,
		registers: (info.registers || []).map(r => `0x${(r >>> 0).toString(16)}`)
	};
}

const PollingPolicy = {
	DEFAULT: particleUsb.PollingPolicy.DEFAULT,
	FAST: () => 5,
	RELAXED: (n) => Math.min(1000, (n + 1) * 250)
};

function usbDevicePortPath(dev) {
	return dev.busNumber.toString() + '-' + dev.portNumbers.join('.');
}

class Device extends EventEmitter {
	constructor({ id, name, platform, portPath, log }) {
		super();
		this._log = log; // Logger instance
		this._id = id; // Device ID
		this._name = name; // Device name
		this._platform = platform; // Device platform
		this._portPath = portPath; // USB port path
		this._usbDev = null; // USB device
		this._attached = false; // Whether the device is attached to the system
		this._willDetach = false; // Whether the device is expected to detach from the system
		this._opening = false; // Whether the device is being opened
		this._closing = false; // Whether the device is being closed
		this._needClose = false; // Whether the device needs to be closed
		this._lastAttach = 0; // Time when the device last attached to the system
		this._attachChanges = 0; // Number of times the device attached to or detached from the system
		this._recoveryResets = 0; // Number of USB recovery resets not yet attributed to a test
		this._testAppBinFile = null; // File name of the test binary that is currently running on the device
		this._panicResolver = null; // PanicResolver used for panic info symbolication
		this._moduleHashes = null; // Module hashes fetched alongside the first panic info
		this._deviceLogEnabled = false; // Whether the device collects its logging output
		this._deviceLogWarned = false; // Whether the user was warned that the device log is not available
		this._deviceLogAvailable = false; // Whether the device was collecting its logging output during the current test
		this._deviceLogData = ''; // Logging output received from the device
		this._deviceLogRead = null; // Promise for the pending read of the device log
		this._deviceLogTimer = null; // Device log polling timer
		this._deviceLogPaused = false; // Whether reading of the device log is paused by the test
		this._deviceLogFile = null; // DeviceLogFile to which the logging output is saved
	}

	async getTests() {
		const rep = await this._request({ c: 'l' }); // List tests
		return rep.data;
	}

	async readMailbox() {
		const rep = await this._request({ c: 'M' });
		if (rep && rep.data) {
			// `id` is an internal correlation token for the ACK mechanism,
			// don't surface it to listeners of the 'mailbox' event.
			const { id: _mboxId, ...emitted } = rep.data;
			this.emit('mailbox', emitted);
		}
		return rep.data;
	}

	async ackMailbox(id) {
		await this._request({ c: 'A', id });
	}

	async initSuite(param) {
		const req = { c: 'i' }; // Init suite
		switch (param.systemMode) {
			case 'default': req.m = 'd'; break;
			case 'automatic': req.m = 'a'; break;
			case 'semi-automatic': req.m = 's'; break;
			case 'manual': req.m = 'm'; break;
			case 'safe-mode': req.m = 'S'; break;
		}
		switch (param.systemThread) {
			case 'enabled': req.t = 1; break;
			case 'disabled': req.t = 0; break;
		}
		if (param.clearBackupMemory) {
			req.b = 1;
		}
		const network = param.network || config.get('network');
		if (network) {
			switch (network) {
				case 'wifi': req.n = 'w'; break;
				case 'ethernet': req.n = 'e'; break;
				case 'cellular': req.n = 'c'; break;
			}
		}
		if (param.deviceLog) {
			req.l = DeviceLogLevel[config.get('deviceLogLevel')];
			const filter = encodeDeviceLogFilter(config.get('deviceLogFilter'));
			if (filter) {
				req.f = filter;
			}
			const bufferSize = config.get('deviceLogBufferSize');
			if (bufferSize) {
				req.s = bufferSize * 1024;
			}
		}
		await this._request(req);
		this._deviceLogEnabled = !!param.deviceLog;
		this._deviceLogWarned = false;
		this._deviceLogAvailable = this._deviceLogEnabled;
	}

	async startTest(name) {
		await this._request({ c: 't', t: name }); // Start test
	}

	// Reads the logging output collected by the device since the last read. Never rejects, a failure
	// to read the log must not affect the test. The amount of data read at once is limited unless `all`
	// is set. A device that is not ready is only opened if `open` is set
	async readDeviceLog({ timeout, all = false, open = true } = {}) {
		if (!this._deviceLogEnabled || this._deviceLogPaused || !this._attached || this._willDetach) {
			return;
		}
		while (all && this._deviceLogRead) {
			await this._deviceLogRead;
		}
		if (!this._deviceLogRead) {
			this._deviceLogRead = this._readDeviceLog({ timeout, all, open }).finally(() => {
				this._deviceLogRead = null;
			});
		}
		await this._deviceLogRead;
	}

	async _readDeviceLog({ timeout, all, open }) {
		const timeoutAt = Date.now() + DEVICE_LOG_MAX_READ_TIME;
		try {
			for (let i = 0; all ? Date.now() < timeoutAt : i < DEVICE_LOG_MAX_READS; ++i) {
				if (!open && !this._isReady()) {
					break;
				}
				const rep = await this._request({ c: 'd' }, { timeout, pollingPolicy: PollingPolicy.FAST, json: false }); // Read device log
				const data = rep.data || '';
				this._deviceLogData += data;
				this._deviceLogFile?.write(data);
				if (Buffer.byteLength(data) < DEVICE_LOG_MAX_REPLY_SIZE) {
					break;
				}
			}
		} catch (err) {
			if (!(err instanceof RunnerError)) {
				this._markDeviceLog(DEVICE_LOG_READ_ERROR_MARK);
				this.markDeviceLogFile(DEVICE_LOG_READ_ERROR_MARK);
			} else if (!this._deviceLogWarned && (err.code === RESULT_INVALID_STATE || err.code === RESULT_NOT_SUPPORTED)) {
				const msg = (err.code === RESULT_INVALID_STATE) ?
					'Device log is not available: its buffer is too large for the device or the backup RAM was cleared' :
					'Device log is not available: the test application does not support it or the device is in safe mode';
				this._log.warn(msg);
				this.markDeviceLogFile(msg);
				this._deviceLogWarned = true;
			}
			this._log.debug(`Failed to read device log: ${err.message}`);
		}
	}

	_markDeviceLog(text) {
		const mark = `${text}\r\n`;
		if (this._deviceLogData.endsWith(mark)) {
			return;
		}
		if (this._deviceLogData && !this._deviceLogData.endsWith('\n')) {
			this._deviceLogData += '\r\n';
		}
		this._deviceLogData += mark;
	}

	// Discards the logging output of the previous test. The output that hasn't been read yet, such as the
	// boot log of the device, is kept and separated from the output of the new test
	async startTestLog({ timeout } = {}) {
		this._deviceLogAvailable = this._deviceLogEnabled;
		this.takeDeviceLog();
		await this.readDeviceLog({ timeout, all: true });
		if (this._deviceLogData) {
			this._markDeviceLog(DEVICE_LOG_TEST_STARTED_MARK);
		}
	}

	// Returns the logging output received from the device since the last call
	takeDeviceLog() {
		const data = this._deviceLogData;
		this._deviceLogData = '';
		return data;
	}

	setDeviceLogFile(file) {
		this._deviceLogFile = file;
	}

	markDeviceLogFile(text) {
		this._deviceLogFile?.mark(text);
	}

	get deviceLogAvailable() {
		return this._deviceLogAvailable && !this._deviceLogWarned && !this._deviceLogPaused;
	}

	get deviceLogPaused() {
		return this._deviceLogPaused;
	}

	// Stops reading the device log until the test suite is initialized again
	stopDeviceLog() {
		this.stopDeviceLogPolling();
		this._deviceLogEnabled = false;
	}

	// Reads the device log periodically while a JavaScript test is running. Polling never opens the
	// device and stops as soon as the test starts using the device itself
	startDeviceLogPolling() {
		this.stopDeviceLogPolling();
		if (!this._deviceLogEnabled || this._deviceLogPaused) {
			return;
		}
		this._deviceLogTimer = setInterval(() => {
			this.readDeviceLog({ open: false });
		}, DEVICE_LOG_POLLING_INTERVAL);
	}

	stopDeviceLogPolling() {
		clearInterval(this._deviceLogTimer);
		this._deviceLogTimer = null;
	}

	// Stops reading the device log until resumeDeviceLog() is called or the test suite ends. The device keeps
	// collecting its logging output
	async pauseDeviceLog() {
		this._deviceLogPaused = true;
		this.stopDeviceLogPolling();
		await this._deviceLogRead;
	}

	resumeDeviceLog() {
		if (!this._deviceLogPaused) {
			return;
		}
		this._deviceLogPaused = false;
		this.startDeviceLogPolling();
	}

	async waitTest(options) {
		let result = null;
		try {
			result = await this._waitTest(options);
		} catch (err) {
			this.takeRecoveryResets();
			throw err;
		}
		if (this.takeRecoveryResets()) {
			const msg = 'Device was reset by USB recovery during the test';
			this._log.error(msg);
			if (result.result !== TestResult.FAILED) {
				result.result = TestResult.FAILED;
				try {
					const rep = await this._request({ c: 'L' }); // Get log
					result.log = rep.data.trim();
				} catch (_err) {
					result.log = '';
				}
				this.takeRecoveryResets();
			}
			result.log = result.log ? `${msg}\n${result.log}` : msg;
		}
		return result;
	}

	async _waitTest({ timeout = DEFAULT_TEST_TIMEOUT } = {}) {
		let testResult = undefined;
		let panicInfoText = null; // Formatted panic info if the device panicked during the test
		let panicInfoReported = null; // Structured panic info of the same panic
		const mboxMessages = [];
		const timeoutAt = Date.now() + timeout;

		let expectingReset = false;
		let expectingSafeMode = false;
		let expectingPanic = false;
		let inSafeMode = false;
		const timeoutError = () => new Error(inSafeMode ? 'Test timeout: device is still in safe mode' : 'Test timeout');

		for (;;) {
			const t1 = Date.now();
			const reqTimeout = timeoutAt - t1;
			// Do not pass a zero timeout to particle-usb as it won't set a timer for the request in this case
			if (reqTimeout <= 0) {
				throw timeoutError();
			}

			if (!expectingSafeMode && !expectingReset && !expectingPanic) {
				try {
					const mbox = await this.readMailbox();
					const attachChanges = this._attachChanges;
					// The device may reset once the message is acknowledged
					await this.readDeviceLog();
					if (mbox) {
						this._log.debug('Mailbox message', mbox);
						// `id` is an internal correlation token for the ACK mechanism. strip it from what's
						// exposed to tests via mboxMessages so deep-equal assertions on shape don't break.
						// mbox.id is still used below for ackMailbox().
						const { id: _mboxId, ...mboxClean } = mbox;
						// Capture local state (mboxMessages, expectingReset, expectingSafeMode)
						// BEFORE awaiting ACK. If the ACK call throws, the device-side ACK handler has already run
						// and the device is proceeding and we need our local state to match. setWillDetach()/close()
						// are deferred until AFTER ACK so they don't break ACK's _open() path.
						let isResetMbox = false;
						let isSafeModeMbox = false;
						let isPanicMbox = false;
						if (mboxClean.t && mboxClean.t === MailboxTypes.RESET_PENDING) {
							this._log.info('Device test notified about expected reset');
							isResetMbox = true;
							expectingReset = true;
							mboxMessages.push(mboxClean);
						} else if (mboxClean.t && mboxClean.t === MailboxTypes.SAFE_MODE_PENDING) {
							this._log.info('Device test notified about expected safe mode');
							isSafeModeMbox = true;
							expectingSafeMode = true;
							expectingReset = true;
							mboxMessages.push(mboxClean);
						} else if (mboxClean.t && mboxClean.t === MailboxTypes.PANIC_PENDING) {
							this._log.info('Device test notified about expected panic');
							isPanicMbox = true;
							expectingPanic = true;
							mboxMessages.push(mboxClean);
						} else if (mboxClean.t) {
							mboxMessages.push(mboxClean);
						}
						if (typeof mbox.id === 'number') {
							try {
								await this.ackMailbox(mbox.id);
							} catch (_ackErr) {
								// Device-side ACK handler already ran (deferred completion w/ ACK_DELAY_MS)
								// ACK response can race with USB detach on sleep entry, consume.
							}
						}
						if (isResetMbox || isSafeModeMbox || isPanicMbox) {
							if (this._attachChanges === attachChanges) {
								this.setWillDetach(true);
							}
							await this.close();
						}
					}
				} catch (_err) {
					this._log.debug('Failed to receive mailbox message');
				}
			}

			let rep = null;
			try {
				rep = await this._request({ c: 's' }, { timeout: reqTimeout, pollingPolicy: PollingPolicy.RELAXED }); // Get status
				inSafeMode = false;
			} catch (err) {
				const safeModeReply = expectingSafeMode && err instanceof RunnerError && err.code === RequestResult.NOT_SUPPORTED;
				if (safeModeReply) {
					inSafeMode = true;
				}
				if ((safeModeReply || err instanceof particleUsb.TimeoutError) && Date.now() >= timeoutAt) {
					// "Request timeout" -> "Test timeout"
					throw timeoutError();
				} else if (Date.now() < timeoutAt && (safeModeReply || err instanceof particleUsb.UsbError)) {
					// Transient USB error (e.g. Linux xhci_hcd phantom EPIPE): treat as "still running" so
					// the next loop iteration retries instead of escalating to a fixture recovery reset of
					// both devices. Previously this swallow only fired in safe-mode; broadening it to any
					// in-window UsbError is what lets the ACK retry land.
					rep = { result: RequestResult.STATUS_RUNNING };
					if (expectingSafeMode) {
						this.setWillDetach(true);
					}
				} else {
					// FIXME: we may sometimes get 'Timeout while opening the device' exception even though
					// the device should already be openable. Close and retry until test timeout.
					// Alternatively we may try resetting it as well, but that may cause issues for the tests
					// as an expected reset may be a sleep call instead.
					if ((expectingReset || expectingSafeMode || expectingPanic) && err.message.includes('Timeout while opening')) {
						await this.close();
						rep = { result: RequestResult.STATUS_RUNNING };
					} else {
						throw err;
					}
				}
			}
			const dt = Date.now() - t1;
			if (rep.result !== RequestResult.STATUS_RUNNING) {
				switch (rep.result) {
					case RequestResult.STATUS_PASSED: {
						testResult = TestResult.PASSED;
						break;
					}
					case RequestResult.STATUS_FAILED: {
						testResult = TestResult.FAILED;
						break;
					}
					case RequestResult.STATUS_SKIPPED: {
						testResult = TestResult.SKIPPED;
						break;
					}
					case RequestResult.STATUS_WAITING: {
						if (expectingPanic) {
							// The device notified about an upcoming panic and rebooted; the panic
							// record must be set. Verify and consume it so that the following tests
							// see a clean device, and report it the same way an unexpected panic is
							// reported, including symbolication
							const panicInfo = await this.fetchAndClearPanicInfo().catch(() => null);
							if (panicInfo) {
								testResult = TestResult.PASSED;
								panicInfoReported = await this._symbolicatePanicInfo(panicInfo);
								panicInfoText = formatPanicInfo({ ...panicInfoReported, ...panicInfo });
								this._log.info(`Device panicked as expected: ${panicInfoText}`);
							} else {
								testResult = TestResult.FAILED;
								this._log.error('Device notified about an expected panic but no panic info is stored');
							}
							this.setWillDetach(false);
							break;
						}
						if (expectingReset || expectingSafeMode) {
							// The device has reset. If the reset was actually caused by a panic, the
							// retained panic record is set and the panic info requests can fetch it
							const panicInfo = await this.fetchAndClearPanicInfo().catch(() => null);
							if (panicInfo) {
								testResult = TestResult.FAILED;
								panicInfoReported = await this._symbolicatePanicInfo(panicInfo);
								panicInfoText = formatPanicInfo({ ...panicInfoReported, ...panicInfo });
								this._log.error(`Device panicked instead of the expected reset: ${panicInfoText}`);
							} else {
								testResult = TestResult.PASSED;
							}
							this.setWillDetach(false);
							break;
						}
						/* falls through */
					}
					default: {
						// A WAITING status without a prior reset notification means the device rebooted
						// unexpectedly - fetch the panic info to see if it panicked
						if (rep.result === RequestResult.STATUS_WAITING) {
							const panicInfo = await this.fetchAndClearPanicInfo().catch(() => null);
							if (panicInfo) {
								const report = await this._symbolicatePanicInfo(panicInfo);
								panicInfoText = formatPanicInfo({ ...report, ...panicInfo });
								this._log.error(`Device panicked: ${panicInfoText}`);
								const err = new Error(`Device rebooted unexpectedly due to a panic: ${panicInfoText}`);
								err.panicInfo = report;
								throw err;
							}
						}
						throw new Error(`Unexpected test status: ${rep.result}`);
					}
				}
				break;
			}
			await delay(Math.min(1000, dt));
		}
		const finalPanic = await this.fetchAndClearPanicInfo().catch(() => null);
		if (finalPanic) {
			// A panic record is still set: the device rebooted at some point during the test and
			// none of the checkpoint checks observed it (e.g. the test re-ran after the reboot)
			const report = await this._symbolicatePanicInfo(finalPanic);
			const formatted = formatPanicInfo({ ...report, ...finalPanic });
			this._log.error(`Device panicked during test: ${formatted}`);
			if (!panicInfoReported) {
				panicInfoReported = report;
				panicInfoText = formatted;
			}
			if (testResult === TestResult.PASSED) {
				testResult = TestResult.FAILED;
			}
		}
		const result = { result: testResult };
		if (testResult === TestResult.FAILED) {
			try {
				const rep = await this._request({ c: 'L' }); // Get log
				result.log = rep.data.trim();
			} catch (_err) {
				// The device may be unreachable after a panic reset; the panic info is the diagnostic
				result.log = '';
			}
			if (panicInfoText) {
				result.log = `${panicInfoText}\n${result.log}`;
			}
		}
		if (panicInfoText) {
			result.panicInfoText = panicInfoText;
		}
		if (panicInfoReported) {
			result.panicInfo = panicInfoReported;
		}
		// Consume all mailbox messages
		for (;;) {
			try {
				const mbox = await this.readMailbox();
				if (mbox && mbox.t) {
					// Strip the internal correlation `id` from the test-visible message (see comment in main loop above)
					const { id: _mboxId, ...mboxClean } = mbox;
					mboxMessages.push(mboxClean);
					// ACK so the entry is popped from the device-side queue and the kernel-bug workaround (OUT
					// between control INs) stays engaged on the next read. Same swallow semantics as the main-loop ACK.
					if (typeof mbox.id === 'number') {
						try {
							await this.ackMailbox(mbox.id);
						} catch (_ackErr) {
							// ACK response can race with device detach/reset at end of test, consume.
						}
					}
				} else {
					break;
				}
			} catch (_err) {
				break;
			}
		}
		result.mailBox = mboxMessages;
		return result;
	}

	async flash(binFile) {
		this.stopDeviceLogPolling();
		const bin = fs.readFileSync(binFile);
		await this._open();
		await this._usbDev.disconnectFromCloud({ force: true });
		this.markDeviceLogFile(`flashing ${path.basename(binFile)}`);
		this.setWillDetach(true);
		try {
			await this._usbDev.updateFirmware(bin, { timeout: DEVICE_FLASH_TIMEOUT });
			this.emit('reset');
		} catch (err) {
			this.setWillDetach(false);
			throw err;
		}
		// The flashed application changed: the module hashes fetched earlier describe the
		// previous firmware and must not be used to match ELFs for panic symbolication
		this._moduleHashes = null;
		await this._close();
	}

	async reset() {
		this.stopDeviceLogPolling();
		await this._open();
		this.markDeviceLogFile('resetting device');
		try {
			this.setWillDetach(true);
			await this._usbDev.reset({ timeout: DEVICE_RESET_TIMEOUT });
		} catch (err) {
			if (err instanceof particleUsb.UsbError) {
				// The device has either reset or failed to receive the request, we can't know for sure
				throw err;
			}
			try {
				await this._usbDev.reset({ force: true });
			} catch (_err) {
				// Forced reset always fails at the host side, so ignore the second error
			}
		} finally {
			await this._close();
			this.emit('reset');
		}
	}

	async close() {
		await this._close();
	}

	setAttached(attached) {
		if (this._attached !== attached) {
			++this._attachChanges;
			if (attached) {
				this._lastAttach = Date.now();
			} else {
				this.setWillDetach(false);
				if (this._usbDev && this._usbDev.isOpen) {
					this._needClose = true;
				}
			}
			this._attached = attached;
			this.markDeviceLogFile(attached ? 'device attached' : 'device detached');
			this.emit('_attached', attached);
		}
	}

	setWillDetach(detach) {
		this._willDetach = detach;
	}

	setTestAppBinFile(file) {
		this._testAppBinFile = file;
	}

	setPanicResolver(resolver) {
		this._panicResolver = resolver;
	}

	resetTestAppBinFile() {
		this._testAppBinFile = null;
	}

	async getUsbDevice() {
		this.stopDeviceLogPolling();
		await this._open();
		return this._usbDev;
	}

	async getPanicInfo() {
		await this._open();
		const usbDev = this._usbDev;
		// Returns null if no panic data is available. The request is only supported by devices
		// running firmware built with the diagnostics control requests (Device OS 6.x+)
		let info = null;
		try {
			const rep = await usbDev.sendProtobufRequest('GetLastPanicInfoRequest', null, { timeout: PANIC_REQUEST_TIMEOUT });
			info = {
				code: rep.code,
				pc: rep.pc,
				lr: rep.lr,
				extraCode: rep.extra_code || 0,
				text: rep.text || '',
				registers: Array.from(rep.registers || [])
			};
		} catch (err) {
			// Duck-type on the request result: NOT_FOUND - no panic data is stored,
			// NOT_SUPPORTED - the firmware is older than the panic info requests
			if (err.result === RESULT_NOT_FOUND || err.result === RESULT_NOT_SUPPORTED) {
				if (err.result === RESULT_NOT_SUPPORTED) {
					this._log.debug('Device firmware does not support panic info requests');
				}
				return null;
			}
			throw err;
		}
		return info;
	}

	// Returns the SHA-256 hashes of the modules currently flashed to the device, by
	// FirmwareModuleType (see proto_defs/cloud/describe.proto). Used to pick the matching
	// ELF files for symbolication of panic info
	async getModuleHashes() {
		await this._open();
		let rep;
		try {
			rep = await this._usbDev.sendProtobufRequest('GetModuleInfoRequest', null, { timeout: PANIC_REQUEST_TIMEOUT });
		} catch (err) {
			// The device may be running firmware without support for this request
			if (err.result === RESULT_NOT_SUPPORTED) {
				this._log.debug('Device firmware does not support module info requests');
				return null;
			}
			throw err;
		}
		const hashes = {};
		for (const m of (rep.modules || [])) {
			if (m.hash && m.hash.length) {
				hashes[m.type] = Buffer.from(m.hash);
			}
		}
		return hashes;
	}

	async clearPanicInfo() {
		await this._open();
		try {
			await this._usbDev.sendProtobufRequest('ClearLastPanicInfoRequest', null, { timeout: PANIC_REQUEST_TIMEOUT });
		} catch (err) {
			this._log.debug(`Failed to clear panic info: ${err.message}`);
		}
	}

	// Fetches the last panic info and clears the stored record, so that a record observed later
	// is known to originate from a later test. Returns null if no panic data is stored or the
	// device firmware doesn't support the requests.
	// The panicked device has rebooted by the time the panic info is readable, so the module
	// hashes used for symbolication can be fetched in the same window - but only once, when a
	// panic is actually observed
	async fetchAndClearPanicInfo() {
		const info = await this.getPanicInfo().catch(err => {
			this._log.debug(`Failed to fetch panic info: ${err.message}`);
			return null;
		});
		if (info) {
			if (!this._moduleHashes) {
				this._moduleHashes = await this.getModuleHashes().catch(err => {
					this._log.debug(`Failed to fetch module hashes: ${err.message}`);
					return null;
				});
			}
			await this.clearPanicInfo();
		}
		return info;
	}

	// Checks the device for a leftover panic record after a test and, when one is found,
	// symbolicates it and returns a failure error. Used for tests whose body runs on the
	// host (JavaScript tests interacting with the device directly), where the waitTest()
	// panic checkpoints don't apply: a panic during such a test only surfaces as a confusing
	// USB error, and the record would otherwise be attributed to the next test. A record
	// left over from before the suite started is consumed and discarded in init() instead.
	// Returns null if no panic was recorded
	async checkPanicAfterTest() {
		const info = await this.fetchAndClearPanicInfo();
		if (!info) {
			return null;
		}
		const report = await this._symbolicatePanicInfo(info);
		const formatted = formatPanicInfo({ ...report, ...info });
		this._log.error(`Device panicked during test: ${formatted}`);
		const err = new Error(`Device panicked during test: ${formatted}`);
		err.panicInfo = report;
		return err;
	}

	async _symbolicatePanicInfo(info) {
		const report = panicInfoReport(info);
		if (!this._panicResolver) {
			return report;
		}
		try {
			return await this._panicResolver.symbolicatePanicInfo(report, this._moduleHashes);
		} catch (err) {
			this._log.debug(`Failed to symbolicate panic info: ${err.message}`);
			return report;
		}
	}

	get id() {
		return this._id;
	}

	get name() {
		return this._name;
	}

	get displayName() {
		if (this._name) {
			return `${this._id} (${this._name})`;
		}
		return this._id;
	}

	get platform() {
		return this._platform;
	}

	get portPath() {
		return this._portPath;
	}

	get testAppBinFile() {
		return this._testAppBinFile;
	}

	async _request(req, { timeout = DEFAULT_REQUEST_TIMEOUT, pollingPolicy = PollingPolicy.DEFAULT, json = true } = {}) {
		await this._open();
		let close = false;
		const attachChanges = this._attachChanges;
		try {
			const rep = await this._usbDev.sendControlRequest(TEST_REQUEST_TYPE, JSON.stringify(req),
				{ timeout, pollingPolicy });
			if (json && rep.data) {
				rep.data = JSON.parse(rep.data);
			}
			if (rep.result < 0) {
				throw new RunnerError(`Runner command failed, code: ${rep.result}`, rep.result);
			}
			if (rep.result === RequestResult.RESET_PENDING) {
				if (this._attachChanges === attachChanges) {
					this.setWillDetach(true);
				}
				close = true;
			}
			return rep;
		} catch (err) {
			if (!(err instanceof RunnerError) && !(err instanceof particleUsb.UsbError)) {
				close = true;
			}
			throw err;
		} finally {
			if (close) {
				await this._close();
			}
		}
	}

	_isReady() {
		return this._attached && !this._willDetach && !this._needClose && !this._opening && !this._closing &&
				!!this._usbDev && this._usbDev.isOpen;
	}

	async _open() {
		let timeoutAt = Date.now() + DEVICE_OPEN_TIMEOUT;
		const canOpen = () => (!this._opening && !this._closing);
		while (!canOpen()) {
			const p = new Promise((resolve, reject) => {
				let timer = null;
				const onChange = () => {
					if (canOpen()) {
						clearTimeout(timer);
						this.off('_opening', onChange);
						this.off('_closing', onChange);
						resolve();
					}
				};
				const onTimeout = () => {
					this.off('_opening', onChange);
					this.off('_closing', onChange);
					reject(new Error('Timeout while opening the device'));
				};
				this.on('_opening', onChange);
				this.on('_closing', onChange);
				timer = setTimeout(onTimeout, Math.max(0, timeoutAt - Date.now()));
			});
			await p;
		}
		this._opening = true;
		this.emit('_opening', true);
		try {
			let attachRetries = DEVICE_OPEN_RETRIES;
			let recovered = false;
			const initialAttachChanges = this._attachChanges;
			const isAttached = () => (this._attached && !this._willDetach);
			attach: for (;;) {
				while (!isAttached()) {
					const p = new Promise((resolve, reject) => {
						let timer = null;
						const onChange = () => {
							if (isAttached()) {
								clearTimeout(timer);
								this.off('_attached', onChange);
								resolve();
							}
						};
						const onTimeout = () => {
							this.off('_attached', onChange);
							reject(new Error('Timeout while opening the device'));
						};
						this.on('_attached', onChange);
						timer = setTimeout(onTimeout, Math.max(0, timeoutAt - Date.now()));
					});
					try {
						await p;
					} catch (err) {
						const wasAttached = this._attached;
						if (wasAttached) {
							// Next time, do not wait for the device to reattach
							this.setWillDetach(false);
						}
						// Try once more
						// XXX: There seems to be some kind of a problem at least on HIL that prevents
						// devices from being recognized as re-attached unless we close. Once done,
						// they immediately get picked up as attached by node-usb.
						if (this._usbDev) {
							await this._usbDev.close({ processPendingRequests: false });
						}
						this._usbDev = null;
						if (wasAttached) {
							this._log.verbose('Device did not detach, opening it again');
							timeoutAt = Date.now() + DEVICE_OPEN_TIMEOUT;
							continue;
						}
						const reset = await this._resetUSBConnection('1', err.message);
						if (attachRetries--) {
							timeoutAt = Date.now() + (reset ? DEVICE_RECOVERY_ATTACH_TIMEOUT : DEVICE_OPEN_TIMEOUT);
						} else {
							throw err;
						}
					}
				}
				if (this._needClose) {
					this._needClose = false;
					if (this._usbDev) {
						await this._usbDev.close({ processPendingRequests: false });
					}
				}
				if (!this._usbDev || !this._usbDev.isOpen) {
					const attachChanges = this._attachChanges;
					const dt = this._lastAttach ? (Date.now() - this._lastAttach) : 0;
					if (dt < DEVICE_DELAY_AFTER_ATTACH) {
						await delay(DEVICE_DELAY_AFTER_ATTACH - dt);
					}
					let openRetries = DEVICE_OPEN_RETRIES;
					let openFailed = false;
					let dev = null;
					this._log.debug('Opening USB device');
					for (;;) {
						if (Date.now() >= timeoutAt) {
							const err = new Error('Timeout while opening the device');
							// A detach and an attach is a regular re-enumeration
							const reenumerating = this._attachChanges - initialAttachChanges > 2;
							if (recovered || !(openFailed || reenumerating) || !(await this._recover(dev, '1', err.message))) {
								throw err;
							}
							recovered = true;
							timeoutAt = Date.now() + DEVICE_RECOVERY_ATTACH_TIMEOUT;
							continue attach;
						}
						dev = null;
						try {
							const devs = await particleUsb.getDevices();
							dev = devs.find(dev => usbDevicePortPath(dev.usbDevice.internalObject) === this._portPath);
							if (!dev) {
								throw new Error('Device not found');
							}
							await dev.open();
							if (this._attachChanges !== attachChanges) {
								await dev.close({ processPendingRequests: false });
								this._log.debug('Device detached while opening, waiting for it to attach');
								continue attach;
							}
							this._usbDev = dev;
							break;
						} catch (err) {
							openFailed = true;
							if (dev) {
								await dev.close({ processPendingRequests: false });
							}
							if (!this._attached || this._attachChanges !== attachChanges) {
								this._log.debug('Device detached while opening, waiting for it to attach');
								continue attach;
							}
							if (openRetries) {
								--openRetries;
								await delay(DEVICE_DELAY_AFTER_ATTACH + Math.ceil(Math.random() * (DEVICE_OPEN_MAX_RETRY_DELAY -
										DEVICE_OPEN_MIN_RETRY_DELAY)));
								continue;
							}
							const tag = dev ? '2c' : '2a';
							const reason = dev ? err.message : 'device not found by portPath';
							if (recovered || !(await this._recover(dev, tag, reason))) {
								throw err;
							}
							recovered = true;
							timeoutAt = Math.max(timeoutAt, Date.now()) + DEVICE_RECOVERY_ATTACH_TIMEOUT;
							continue attach;
						}
					}
				}
				break;
			}
		} finally {
			this._opening = false;
			this.emit('_opening', false);
		}
	}

	// Reset a device that fails to open and wait until it attaches again. Returns true if the device
	// was reset, false otherwise
	async _recover(dev, tag, reason) {
		if (!(await this._resetUSBConnection(tag, reason))) {
			return false;
		}
		if (!(await this._waitForReattach(DEVICE_RECOVERY_ATTACH_TIMEOUT))) {
			this._log.warn(`[${tag}] Device did not re-attach after USB recovery`);
			if (dev && this._attached) {
				await this._resetUSBPort(dev, tag, 'device did not re-attach');
			}
		}
		return true;
	}

	// Reset the USB port of a device that looks attached but fails to open. Unlike the other recovery
	// methods, this doesn't reboot the device. Returns true if the device can be opened again, false otherwise
	async _resetUSBPort(dev, tag, reason) {
		this._log.warn(`[${tag}] Resetting USB port ${this._portPath} of device ${this._id}: ${reason}`);
		this.markDeviceLogFile(`resetting USB port: ${reason}`);
		const usbDev = dev.usbDevice.internalObject;
		let reattaching = false;
		this.setWillDetach(true);
		try {
			usbDev.open();
			try {
				await new Promise((resolve, reject) => {
					usbDev.reset(err => err ? reject(err) : resolve());
				});
			} catch (err) {
				if (err.errno !== usb.LIBUSB_ERROR_NOT_FOUND && err.errno !== usb.LIBUSB_ERROR_NO_DEVICE) {
					throw err;
				}
				// The device is being enumerated again
				reattaching = true;
			} finally {
				usbDev.close();
			}
		} catch (err) {
			this._log.error(`[${tag}] USB port reset failed: ${err.message}`);
			this.setWillDetach(false);
			return false;
		}
		if (reattaching) {
			if (!(await this._waitForReattach(DEVICE_RECOVERY_ATTACH_TIMEOUT))) {
				this._log.warn(`[${tag}] Device did not re-attach after USB port reset`);
				return false;
			}
		} else {
			// The device doesn't have to detach if its descriptors didn't change
			this.setWillDetach(false);
			await delay(DEVICE_DELAY_AFTER_ATTACH);
		}
		this._log.info(`[${tag}] Reset USB port ${this._portPath} of device ${this._id}`);
		++this._recoveryResets;
		this.emit('reset');
		return true;
	}

	// Recovery fallback: Attempt to reset the devices USB port via uhubctl if enabled and installed.
	// If that fails, attempt to reset via OpenOCD if that is enabled. Returns true if the
	// device was reset, false otherwise.
	// If the device currently looks attached, it is marked as about to detach,
	// so that waiting for it to attach sees the reset's detach and re-attach
	async _resetUSBConnection(tag, reason) {
		this._log.warn(`[${tag}] Attempting USB recovery for device ${this._id}: ${reason}`);
		this.markDeviceLogFile(`attempting USB recovery: ${reason}`);
		if (this._attached) {
			this.setWillDetach(true);
		}
		try {
			if (await cycleUSBwithPortPath(this._portPath, { delaySec: 2 })) {
				this._log.info(`[${tag}] uhubctl cycled port ${this._portPath} for device ${this._id}`);
				++this._recoveryResets;
				this.emit('reset');
				return true;
			}
			this._log.verbose(`[${tag}] uhubctl disabled or not installed, trying OpenOCD`);
		} catch (err) {
			this._log.error(`[${tag}] uhubctl error: ${err.message}`);
		}

		for (let i = 0; i < OPENOCD_RESET_ATTEMPTS; ++i) {
			try {
				if (await resetWithOpenOcd(this._id, this._log)) {
					this._log.info(`[${tag}] OpenOCD reset device ${this._id}`);
					++this._recoveryResets;
					this.emit('reset');
					return true;
				}
				break; // OpenOCD is disabled or there's no debugger for this device
			} catch (err) {
				this._log.error(`[${tag}] OpenOCD reset failed: ${err.message}`);
			}
		}

		this._log.warn(`[${tag}] USB recovery failed or disabled, cannot recover from: ${reason}`);
		this.setWillDetach(false);
		return false;
	}

	// Returns the number of USB recovery resets since the last call
	takeRecoveryResets() {
		const n = this._recoveryResets;
		this._recoveryResets = 0;
		return n;
	}

	// Wait until the device is attached and not expected to detach. Resolves to false on timeout
	// instead of rejecting, and clears a pending willDetach so the next attempt doesn't wait forever.
	async _waitForReattach(timeout) {
		const isAttached = () => (this._attached && !this._willDetach);
		if (isAttached()) {
			return true;
		}
		const attached = await new Promise(resolve => {
			let timer = null;
			const onChange = () => {
				if (isAttached()) {
					clearTimeout(timer);
					this.off('_attached', onChange);
					resolve(true);
				}
			};
			timer = setTimeout(() => {
				this.off('_attached', onChange);
				resolve(false);
			}, timeout);
			this.on('_attached', onChange);
		});
		if (!attached) {
			this.setWillDetach(false);
		}
		return attached;
	}

	async _close() {
		const canClose = () => (!this._opening && !this._closing);
		while (!canClose()) {
			const p = new Promise(resolve => {
				const onChange = () => {
					if (canClose()) {
						this.off('_opening', onChange);
						this.off('_closing', onChange);
						resolve();
					}
				};
				this.on('_opening', onChange);
				this.on('_closing', onChange);
			});
			await p;
		}
		this._closing = true;
		this.emit('_closing', true);
		try {
			if (this._usbDev) {
				await this._usbDev.close({ processPendingRequests: false });

				// DEBUG: Leaving this here in case we need it in the future.
				//        I tested leaving this in, and cycling ports every
				//        time they close, but would get some errors rarely
				//        such as "Unable to get serial number descriptor",
				//        which seemed like a result of the device reattaching
				//        just before the device serial was required.
				//
				//        If any stuck open/closed port should appear again,
				//        enabling this again might be a good test.
				//
				// await cycleUSBwithPortPath(this._portPath, { delaySec: 2 })
				// 	.then(() => this._log.info('[3] Cycled USB hub.port device is attached to'))
				// 	.catch(err => this._log.error('[3] Cycle USB failed:', err.message));
			}
		} finally {
			this._needClose = false;
			this._closing = false;
			this.emit('_closing', false);
		}
	}
}

/**
 * Device manager.
 */
class DeviceManager {
	constructor({ apiClient, log }) {
		this._log = log; // Logger instance
		this._apiClient = apiClient; // API client
		this._devicePool = null; // Devices without a fixture indexed by platform ID
		this._fixtures = null; // Devices indexed by fixture name and platform ID
		this._fixturesByDeviceId = null; // Fixture names indexed by device ID
		this._allDevices = null; // All detected devices
		this._onAttachFn = (dev) => { // Listener for node-usb 'attach' events
			this._setAttached(dev, true);
		};
		this._onDetachFn = (dev) => { // Listener for node-usb 'detach' events
			this._setAttached(dev, false);
		};
	}

	async init(enabledPlatforms) {
		this._log.verbose('Enumerating USB devices');
		const devs = await this._getLocalDevices();
		if (!devs.length) {
			throw new Error('No USB devices found');
		}
		this._log.verbose('Retrieving devices from the cloud');
		await this._fetchDeviceInfo(devs);
		// Initialize device index
		this._initDeviceIndex(devs, enabledPlatforms);
		for (const dev of this._allDevices) {
			dev.setAttached(true);
		}
		usb.on('attach', this._onAttachFn);
		usb.on('detach', this._onDetachFn);
	}

	async shutdown() {
		usb.off('attach', this._onAttachFn);
		usb.off('detach', this._onDetachFn);
		if (this._allDevices) {
			for (const dev of this._allDevices) {
				await dev.close();
			}
		}
	}

	getDevice({ platform, fixture }) {
		let platforms = null;
		if (fixture) {
			platforms = this._fixtures.get(fixture);
			if (!platforms) {
				throw new Error(`Unknown fixture: ${fixture}`);
			}
		} else {
			platforms = this._devicePool;
		}
		let id = platform.id;
		if (platform.mixed && Array.from(platforms.keys()).length === 1) {
			id = Array.from(platforms.keys())[0];
		}
		const devs = platforms.get(id);
		if (!devs || !devs.length) {
			throw new Error('No devices available for the target platform');
		}
		const dev = devs.shift();
		return dev;
	}

	releaseDevice(dev) {
		let platforms = null;
		const fixture = this._fixturesByDeviceId.get(dev.id);
		if (fixture) {
			platforms = this._fixtures.get(fixture);
			if (!platforms) {
				throw new InternalError();
			}
		} else {
			platforms = this._devicePool;
		}
		const devs = platforms.get(dev.platform.id);
		if (!devs) {
			throw new InternalError();
		}
		dev.resetTestAppBinFile();
		devs.push(dev); // Move the device to the back of the queue
	}

	_initDeviceIndex(devs, enabledPlatforms) {
		const devsById = devs.reduce((map, dev) => map.set(dev.id, dev), new Map());
		const devsByName = devs.reduce((map, dev) => dev.name ? map.set(dev.name, dev) : map, new Map());
		const getDevice = (idOrName) => {
			let dev = devsById.get(idOrName);
			if (!dev) {
				dev = devsByName.get(idOrName);
			}
			return dev;
		};
		// Get enabled devices
		const enabledDevIds = new Set();
		for (const idOrName of config.get('devices')) {
			const dev = getDevice(idOrName);
			if (!dev) {
				throw new Error(`Device not found: ${idOrName}`);
			}
			if (enabledPlatforms && !enabledPlatforms.has(dev.platform.id)) {
				this._log.debug(`Skipping device with a disabled platform: ${idOrName}`);
				continue;
			}
			enabledDevIds.add(dev.id);
		}
		// Load fixture settings
		this._fixtures = new Map();
		this._fixturesByDeviceId = new Map();
		this._allDevices = [];
		for (const fixture of config.get('fixtures')) {
			if (this._fixtures.has(fixture.name)) {
				throw new Error(`Duplicate fixture name: ${fixture.name}`);
			}
			const fixtureDevIds = new Set();
			for (const idOrName of fixture.devices) {
				const dev = getDevice(idOrName);
				if (!dev) {
					if (enabledDevIds.size) {
						this._log.debug(`Skipping disabled device: ${idOrName}`);
						continue;
					}
					throw new Error(`Device not found: ${idOrName}`);
				}
				if (this._fixturesByDeviceId.has(dev.id)) {
					throw new Error(`Device is already used in another fixture: ${idOrName}`);
				}
				if (fixtureDevIds.has(dev.id)) {
					continue;
				}
				let platforms = this._fixtures.get(fixture.name); // Fixture platforms
				if (!platforms) {
					platforms = new Map();
					this._fixtures.set(fixture.name, platforms);
				}
				let devs = platforms.get(dev.platform.id); // Fixture devices
				if (!devs) {
					devs = [];
					platforms.set(dev.platform.id, devs);
				}
				const d = new Device({ ...dev, log: this._log });
				devs.push(d);
				this._fixturesByDeviceId.set(dev.id, fixture.name);
				this._allDevices.push(d);
			}
		}
		// Initialize device pool
		this._devicePool = new Map();
		devs = devs.filter(dev => !this._fixturesByDeviceId.has(dev.id) && (!enabledDevIds.size || enabledDevIds.has(dev.id)));
		for (const dev of devs) {
			let platformDevs = this._devicePool.get(dev.platform.id);
			if (!platformDevs) {
				platformDevs = [];
				this._devicePool.set(dev.platform.id, platformDevs);
			}
			const d = new Device({ ...dev, log: this._log });
			platformDevs.push(d);
			this._allDevices.push(d);
		}
		if (this._devicePool.size) {
			this._log.verbose('Device pool:');
			this._devicePool.forEach(devs => {
				devs.forEach(dev => this._log.verbose(dev.displayName));
			});
		} else {
			this._log.verbose('Device pool is empty');
		}
		if (this._fixtures.size) {
			// TODO: Log fixture settings
		} else {
			this._log.verbose('No fixtures configured');
		}
	}

	async _fetchDeviceInfo(devs) {
		const cloudDevs = await this._apiClient.getDevices();
		const devNames = cloudDevs.reduce((map, dev) => dev.name ? map.set(dev.id, dev.name) : map, new Map());
		devs.forEach(dev => dev.name = devNames.get(dev.id));
		return devs;
	}

	async _getLocalDevices() {
		const devs = [];
		const particleDevs = await particleUsb.getDevices();
		for (const particleDev of particleDevs) {
			let id = null;
			const usbDev = particleDev.usbDevice.internalObject;
			// Make a few attempts to query the device's ID in case it's being used in another process
			let lastError = null;
			let retries = DEVICE_OPEN_RETRIES;
			for (;;) {
				try {
					try {
						usbDev.open();
					} catch (err) {
						throw new Error(`Unable to open device: ${err.message}`);
					}
					const p = new Promise((resolve, reject) => {
						usbDev.getStringDescriptor(usbDev.deviceDescriptor.iSerialNumber, (err, serial) => {
							if (err) {
								return reject(new Error(`Unable to get device serial number: ${err.message}`));
							}
							resolve(serial.replace(/[^\x20-\x7e]/g, '').toLowerCase());
						});
					});
					id = await p;
					lastError = null;
					break;
				} catch (err) {
					lastError = err;
					if (!retries) {
						break;
					}
					--retries;
				} finally {
					try {
						usbDev.close();
					} catch (_err) {
						// Ignore error
					}
				}
				await delay(DEVICE_OPEN_MIN_RETRY_DELAY + Math.ceil(Math.random() * (DEVICE_OPEN_MAX_RETRY_DELAY -
						DEVICE_OPEN_MIN_RETRY_DELAY)));
			}
			if (lastError) {
				this._log.debug(lastError.message);
				continue;
			}
			const platformId = particleDev.platformId;
			if (!isKnownPlatformId(platformId)) {
				this._log.debug('Skipping device with an unsupported platform ID:', id);
				continue;
			}
			const platform = platformForId(platformId);
			const portPath = usbDevicePortPath(usbDev);
			devs.push({ id, platform, portPath });
		}
		return devs;
	}

	_setAttached(usbDev, attached) {
		const portPath = usbDevicePortPath(usbDev);
		const dev = this._allDevices.find(dev => dev.portPath === portPath);
		if (dev) {
			dev.setAttached(attached);
		}
	}

	getPlatformsForFixtures(fixtures) {
		const platforms = [];
		for (const f of fixtures) {
			const fixture = this._fixtures.get(f.name);
			if (fixture) {
				platforms.push(... fixture.keys());
			}
		}
		return Array.from(new Set(platforms));
	}
}

module.exports = {
	TestResult,
	Device,
	DeviceManager,
	formatPanicInfo,
	panicInfoReport
};
