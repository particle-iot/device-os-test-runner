'use strict';
const { expect, sinon } = require('../test');
const { PlatformSuite } = require('./suite');
const { TestResult } = require('./device');

describe('PlatformSuite', () => {
	beforeEach(async () => {
	});

	afterEach(async () => {
		// sinon.restore();
	});

	it('provides init()');
	it('provides shutdown()');
	it('provides runTest()');

	describe('device logs', () => {
		let log;
		let suite;
		let dev;
		let test;

		beforeEach(() => {
			log = { error: sinon.stub(), warn: sinon.stub(), info: sinon.stub(), verbose: sinon.stub(), debug: sinon.stub() };
			dev = {
				id: 'a',
				takeRecoveryResets: sinon.stub().returns(0),
				checkPanicAfterTest: sinon.stub().resolves(null),
				initSuite: sinon.stub().resolves(),
				startTest: sinon.stub().resolves(),
				waitTest: sinon.stub().resolves({ result: TestResult.PASSED, mailBox: [] }),
				reset: sinon.stub().resolves(),
				readDeviceLog: sinon.stub().resolves(),
				startTestLog: sinon.stub().resolves(),
				takeDeviceLog: sinon.stub().returns('line 1\r\nline 2\r\n'),
				deviceLogAvailable: true,
				startDeviceLogPolling: sinon.stub(),
				stopDeviceLogPolling: sinon.stub(),
				resumeDeviceLog: sinon.stub(),
				stopDeviceLog: sinon.stub(),
				setDeviceLogFile: sinon.stub(),
				markDeviceLogFile: sinon.stub()
			};
			suite = new PlatformSuite({ suite: { timeout: () => 1000 }, log });
			suite._ctx = { devices: [dev], apiClient: { setTestDevices: sinon.stub() }, deviceLog: true };
			test = { particle: { devices: [dev], deviceTestName: 'test' }, parent: { particle: {} } };
		});

		it('are enabled when the test suite is initialized', async () => {
			await suite.runTest(test);
			expect(dev.initSuite.firstCall.args[0].deviceLog).to.equal(true);
			expect(dev.startTestLog).to.have.been.calledAfter(dev.checkPanicAfterTest);
			expect(dev.startTestLog).to.have.been.calledBefore(dev.initSuite);
			expect(dev.startDeviceLogPolling).to.have.been.calledAfter(dev.waitTest);
		});

		it('are printed for a failed test', async () => {
			test.state = 'failed';
			await suite.finishTest(test);
			expect(dev.resumeDeviceLog).to.not.have.been.called;
			expect(dev.stopDeviceLogPolling).to.have.been.calledOnce;
			expect(dev.readDeviceLog).to.have.been.calledBefore(dev.takeDeviceLog);
			expect(log.warn).to.have.been.calledOnceWith('Device log:\nline 1\r\nline 2');
		});

		it('are only reported as empty if they are available', async () => {
			test.state = 'failed';
			dev.takeDeviceLog.returns('');
			await suite.finishTest(test);
			expect(log.warn).to.have.been.calledOnceWith('Device log is empty');
			dev.deviceLogAvailable = false;
			await suite.finishTest(test);
			expect(log.warn).to.have.been.calledOnce;
		});

		it('are not printed for a passed test', async () => {
			test.state = 'passed';
			await suite.finishTest(test);
			expect(dev.stopDeviceLogPolling).to.have.been.calledOnce;
			expect(log.warn).to.not.have.been.called;
		});

		it('are not printed when disabled', async () => {
			suite._ctx.deviceLog = false;
			test.state = 'failed';
			await suite.finishTest(test);
			expect(dev.readDeviceLog).to.not.have.been.called;
			expect(log.warn).to.not.have.been.called;
		});

		it('are saved to a separate file for each suite, attempt and device', () => {
			Object.assign(dev, { name: 'my dev/1', displayName: 'a (my dev/1)', platform: { name: 'boron' } });
			suite._suite.particle = { file: 'wiring/ble/ble.spec.js' };
			Object.assign(suite._ctx, { deviceLogDir: '/logs', attempt: 2, fixtures: new Map([['a', { name: 'central' }]]) });
			suite._initDeviceLogFiles();
			expect(dev.setDeviceLogFile.firstCall.args[0]._file).to.equal('/logs/wiring/ble/attempt-2_my_dev_1.log');
			expect(dev.markDeviceLogFile).to.have.been.calledOnceWith(
				'suite started: wiring/ble, attempt 2, boron, a (my dev/1), fixture central');
			dev.setDeviceLogFile.resetHistory();
			suite._ctx.deviceLogDir = '';
			suite._initDeviceLogFiles();
			expect(dev.setDeviceLogFile).to.not.have.been.called;
		});

		it('are saved for all tests with marks for the start and result of each test', async () => {
			suite._ctx.deviceLogDir = '/logs';
			test.title = 'test (1.5s)';
			test.particle.originalTitle = 'test';
			test.parent.title = 'systemThread=enabled';
			await suite.runTest(test);
			expect(dev.markDeviceLogFile).to.have.been.calledAfter(dev.startTestLog);
			expect(dev.markDeviceLogFile).to.have.been.calledBefore(dev.initSuite);
			for (const state of ['passed', 'pending', 'failed']) {
				test.state = state;
				test.err = (state === 'failed') ? new Error('assertion') : undefined;
				dev.readDeviceLog.resetHistory();
				await suite.finishTest(test);
				expect(dev.readDeviceLog).to.have.been.calledOnce;
			}
			expect(dev.markDeviceLogFile.args).to.deep.equal([
				['test started: test (systemThread=enabled)'],
				['test passed: test (systemThread=enabled)'],
				['test skipped: test (systemThread=enabled)'],
				['test failed: test (systemThread=enabled)\nassertion']
			]);
			expect(log.warn).to.have.been.calledOnce;
			expect(log.warn).to.have.been.calledWithMatch('Device log:');
		});

		it('are read before a device is reset after an error', async () => {
			dev.waitTest.rejects(new Error('Test timeout'));
			await expect(suite.runTest(test)).to.be.rejectedWith('Test timeout');
			expect(dev.readDeviceLog).to.have.been.calledBefore(dev.reset);
			expect(dev.stopDeviceLog).to.have.been.calledBefore(dev.reset);
		});
	});

	describe('USB recovery resets', () => {
		let log;
		let suite;
		let devA;
		let devB;

		function fakeDevice(id) {
			return {
				id,
				resets: 0,
				takeRecoveryResets() {
					const n = this.resets;
					this.resets = 0;
					return n;
				},
				checkPanicAfterTest: sinon.stub().resolves(null),
				startTestLog: sinon.stub().resolves(),
				startDeviceLogPolling: sinon.stub(),
				stopDeviceLogPolling: sinon.stub(),
				stopDeviceLog: sinon.stub()
			};
		}

		function jsTest(parent) {
			return { particle: { devices: [] }, parent };
		}

		beforeEach(() => {
			log = {
				error: sinon.stub(), warn: sinon.stub(), info: sinon.stub(), verbose: sinon.stub(),
				debug: sinon.stub(), silly: sinon.stub()
			};
			suite = new PlatformSuite({ suite: {}, log });
			devA = fakeDevice('a');
			devB = fakeDevice('b');
			suite._ctx = { devices: [devA, devB] };
		});

		it('takeRecoveryResetsError() takes the resets of every device and names them', () => {
			devA.resets = 1;
			devB.resets = 2;
			const err = suite.takeRecoveryResetsError(jsTest({ particle: {} }));
			expect(err.message).to.equal('Device was reset by USB recovery during the test: a, b');
			expect(devA.resets).to.equal(0);
			expect(devB.resets).to.equal(0);
			expect(suite.takeRecoveryResetsError(jsTest({ particle: {} }))).to.be.null;
		});

		it('runTest() fails the first test when the device was reset before it', async () => {
			devA.resets = 1;
			await expect(suite.runTest(jsTest({ particle: {} }))).to.be.rejectedWith(
				'Device was reset by USB recovery before the first test');
			expect(devA.resets).to.equal(0);
		});

		it('runTest() fails a test when the device was reset since the previous test', async () => {
			const parent = { particle: {} };
			parent.tests = [jsTest(parent), jsTest(parent), jsTest(parent)];
			await suite.runTest(parent.tests[0]);
			devB.resets = 1;
			await expect(suite.runTest(parent.tests[1])).to.be.rejectedWith(
				'Device was reset by USB recovery since the previous test');
			await suite.runTest(parent.tests[2]);
		});

		it('runTest() discards resets left by a failed previous test', async () => {
			const parent = { particle: {} };
			const prev = { ...jsTest(parent), state: 'failed' };
			const next = jsTest(parent);
			parent.tests = [prev, next];
			await suite.runTest(prev);
			devA.resets = 1;
			await suite.runTest(next);
			expect(devA.resets).to.equal(0);
			expect(log.warn).to.have.been.calledWithMatch('previous, failed test');
		});

		describe('init()', () => {
			let ctx;

			beforeEach(() => {
				ctx = { particle: { devices: [devA, devB] }, skip: sinon.stub() };
				for (const dev of [devA, devB]) {
					dev.setPanicResolver = sinon.stub();
					dev.fetchAndClearPanicInfo = sinon.stub().resolves(null);
				}
				suite._initDevices = sinon.stub().resolves();
				suite._flashApps = sinon.stub().resolves();
				suite._updateTests = sinon.stub().resolves();
			});

			it('discards resets from before flashing with a warning', async () => {
				devA.resets = 1;
				devB.fetchAndClearPanicInfo.callsFake(async () => {
					devB.resets = 1;
					return null;
				});
				await suite.init(ctx);
				expect(devA.resets).to.equal(0);
				expect(devB.resets).to.equal(0);
				expect(log.warn).to.have.been.calledTwice;
				expect(log.warn).to.have.been.calledWithMatch('before the suite started');
			});

			it('keeps resets that happened while flashing or getting the tests', async () => {
				suite._flashApps.callsFake(async () => {
					devA.resets = 1;
				});
				suite._updateTests.callsFake(async () => {
					devB.resets = 1;
				});
				await suite.init(ctx);
				expect(devA.resets).to.equal(1);
				expect(devB.resets).to.equal(1);
			});
		});

		describe('shutdown()', () => {
			let ctx;

			beforeEach(() => {
				ctx = suite._ctx;
				ctx.apiClient = { resetTestDevices: sinon.stub() };
				ctx.deviceManager = { releaseDevice: sinon.stub() };
				for (const dev of [devA, devB]) {
					dev.off = sinon.stub();
					dev.reset = sinon.stub().resolves();
					dev.close = sinon.stub().resolves();
				}
			});

			function expectShutdown() {
				expect(ctx.deviceManager.releaseDevice).to.have.been.calledTwice;
				expect(ctx.apiClient.resetTestDevices).to.have.been.calledOnce;
				expect(suite._ctx).to.be.null;
			}

			it('fails when a device was reset after the last test', async () => {
				devA.resets = 1;
				await expect(suite.shutdown()).to.be.rejectedWith(
					'Device was reset by USB recovery after the last test');
				expect(devA.resets).to.equal(0);
				expectShutdown();
			});

			it('fails when a device needs USB recovery during the final reset', async () => {
				devB.reset.callsFake(async () => {
					devB.resets = 1;
				});
				await expect(suite.shutdown()).to.be.rejectedWith(
					'Device was reset by USB recovery after the last test');
				expect(devB.resets).to.equal(0);
				expectShutdown();
			});

			it('succeeds when no devices were reset', async () => {
				await suite.shutdown();
				expectShutdown();
			});

			it('resumes and saves the device log if it was paused', async () => {
				ctx.deviceLogDir = '/tmp/logs';
				for (const dev of [devA, devB]) {
					dev.resumeDeviceLog = sinon.stub();
					dev.readDeviceLog = sinon.stub().resolves();
					dev.stopDeviceLog = sinon.stub();
					dev.markDeviceLogFile = sinon.stub();
					dev.setDeviceLogFile = sinon.stub();
				}
				devA.deviceLogPaused = true;
				await suite.shutdown();
				expect(devA.readDeviceLog).to.have.been.calledAfter(devA.resumeDeviceLog);
				expect(devA.readDeviceLog).to.have.been.calledBefore(devA.stopDeviceLog);
				expect(devA.readDeviceLog).to.have.been.calledBefore(devA.setDeviceLogFile);
				expect(devB.resumeDeviceLog).to.not.have.been.called;
				expect(devB.readDeviceLog).to.not.have.been.called;
				expectShutdown();
			});
		});

		describe('wrapTestFn()', () => {
			function wrapped(fn) {
				const test = { fn, particle: { devices: [] } };
				suite.wrapTestFn(test);
				return test;
			}

			it('keeps a synchronous test synchronous', () => {
				expect(wrapped(() => 1).fn()).to.equal(1);
			});

			it('fails a synchronous test during which a device was reset', () => {
				const test = wrapped(() => {
					devA.resets = 1;
				});
				expect(() => test.fn()).to.throw('Device was reset by USB recovery during the test');
			});

			it('fails an asynchronous test during which a device was reset', async () => {
				const test = wrapped(async () => {
					devB.resets = 1;
					return 1;
				});
				await expect(test.fn()).to.be.rejectedWith('Device was reset by USB recovery during the test');
				expect(devB.resets).to.equal(0);
			});

			it('passes an asynchronous test without resets and keeps the context', async () => {
				const ctx = { name: 'ctx' };
				const test = wrapped(async function() {
					return this.name;
				});
				expect(await test.fn.call(ctx)).to.equal('ctx');
			});

			it('rethrows the error of a failing test and discards resets', async () => {
				const test = wrapped(async () => {
					devA.resets = 1;
					throw new Error('assertion');
				});
				await expect(test.fn()).to.be.rejectedWith('assertion');
				expect(devA.resets).to.equal(0);
			});

			it('checks the running test rather than the one it was created for', async () => {
				const test = wrapped(async () => {
					devA.resets = 1;
				});
				await test.fn.call({ test: { particle: { devices: [] }, timedOut: true } });
				expect(devA.resets).to.equal(1);
			});

			it('leaves resets alone once the test has timed out', async () => {
				const test = wrapped(async () => {
					test.timedOut = true;
					devA.resets = 1;
				});
				await test.fn();
				expect(devA.resets).to.equal(1);
			});

			it('leaves resets alone once the test has failed with an uncaught exception', async () => {
				const test = wrapped(async () => {
					test.state = 'failed';
					devA.resets = 1;
				});
				await test.fn();
				expect(devA.resets).to.equal(1);
			});

			it('does not wrap tests that take a done callback', () => {
				const fn = (done) => done();
				expect(wrapped(fn).fn).to.equal(fn);
			});
		});

		it('runTest() reports a panic and discards resets of all devices', async () => {
			const parent = { particle: {} };
			await suite.runTest(jsTest(parent));
			devA.checkPanicAfterTest.resolves(new Error('Device panicked during test'));
			devA.resets = 1;
			devB.resets = 1;
			await expect(suite.runTest(jsTest(parent))).to.be.rejectedWith('Device panicked during test');
			expect(devA.resets).to.equal(0);
			expect(devB.resets).to.equal(0);
		});
	});
});
