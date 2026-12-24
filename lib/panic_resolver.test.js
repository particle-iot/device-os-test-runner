'use strict';
const { expect, sinon } = require('../test');
const proxyquire = require('proxyquire');

describe('PanicResolver', () => {
	const resolve = sinon.stub();
	const { PanicResolver } = proxyquire('./panic_resolver', {
		addr2line: {
			Addr2Line: class {
				resolve(address) {
					return resolve(address);
				}
			}
		}
	});

	beforeEach(() => {
		resolve.reset();
	});

	it('symbolicatePanicInfo() lists the functions that the code is inlined into', async () => {
		resolve.withArgs(0x1000).resolves({
			function: 'add', filename: 'atomic.h', line: 1,
			inlinedBy: [{ function: 'foo::Foo::Foo', filename: 'foo.h', line: 2 }]
		});
		resolve.withArgs(0x2000).resolves({ function: 'bar', filename: 'bar.cpp', line: 3 });
		const r = await new PanicResolver({}).symbolicatePanicInfo({ pc: '0x1000', lr: '0x2000' });
		expect(r.pcDecoded).to.eql('add at atomic.h:1\n    inlined by foo::Foo::Foo at foo.h:2');
		expect(r.lrDecoded).to.eql('bar at bar.cpp:3');
	});
});
