"""Virtual radio pair for testing the Windows receiver. No physical transports."""
import asyncio
import json
import sys
from pathlib import Path

from bumble import gatt, hci
from bumble.controller import Controller
from bumble.device import Device
from bumble.keys import MemoryKeyStore
from bumble.link import LocalLink

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from ble_report2 import NotTarget, watch

FIXTURE = json.loads((HERE / '011b-report-map.json').read_text(encoding='utf-8'))
SAMPLES = '4200 4300 4400 4500 4100 2402 2302 e200 e900 ea00 7700 7800 9e01 8901'.split()
P = gatt.Characteristic.Properties
READ = gatt.Characteristic.Permissions.READABLE


def make_device(link, name, address):
    controller = Controller(name, link=link, public_address=address)
    device = Device.with_hci(name, hci.Address(address), controller, controller)
    device.keystore = MemoryKeyStore()
    return device


def make_reports(device, fault):
    pnp = bytes.fromhex(FIXTURE['pnpId2A50'])
    data = bytes.fromhex(' '.join(FIXTURE['hex']))
    if fault == 'PnP ID':
        pnp = pnp[:-2] + b'\x10\x01'
    if fault == 'report map':
        data = data[:-1]
    device.add_service(gatt.Service(gatt.GATT_DEVICE_INFORMATION_SERVICE, [
        gatt.Characteristic(gatt.GATT_PNP_ID_CHARACTERISTIC, P.READ, READ, pnp)]))
    reports = {}
    # Reorder all seven reports on purpose. Don't hard-code the observed 0x2B.
    for ref in reversed(FIXTURE['reportReferences']):
        value = bytes.fromhex(ref['value'])
        if fault == 'Report 2 Input' and value == b'\x03\x01':
            value = b'\x02\x01'
        characteristic = gatt.Characteristic(gatt.GATT_REPORT_CHARACTERISTIC,
            P.READ | (P.NOTIFY if value[1] == 1 else P.WRITE), READ, b'', descriptors=[
                gatt.Descriptor(gatt.GATT_REPORT_REFERENCE_DESCRIPTOR, READ, value)])
        reports[ref['value']] = characteristic
    device.add_service(gatt.Service(gatt.GATT_HUMAN_INTERFACE_DEVICE_SERVICE, [
        *reports.values(), gatt.Characteristic(gatt.GATT_REPORT_MAP_CHARACTERISTIC, P.READ, READ, data)]))
    return reports


async def exercise(fault=None):
    link = LocalLink()
    central = make_device(link, 'test-client', 'F1:00:00:00:00:01')
    remote = make_device(link, 'test-peripheral', 'F1:00:00:00:00:02')
    reports = make_reports(remote, fault)
    events = []
    def emit(edge, usage):
        events.append([edge, usage])
    async def send(key, payload, force=False):
        await remote.notify_subscribers(reports[key], bytes.fromhex(payload), force=force)
        await asyncio.sleep(0)
    try:
        await central.power_on()
        await remote.power_on()
        await remote.start_advertising()
        connection = await central.connect(remote.random_address, timeout=3)
        disconnected = asyncio.Event()
        next(iter(remote.connections.values())).once('disconnection', lambda _: disconnected.set())
        async def disconnect():
            await connection.disconnect()
            await asyncio.wait_for(disconnected.wait(), timeout=2)
        if fault != 'unencrypted':
            await connection.pair()
        expected = central.public_address if fault == 'wrong address' else remote.public_address
        try:
            async with watch(connection, expected, emit) as handle:
                if fault or handle != reports['02 01'].handle or handle == 43:
                    raise AssertionError('unexpected subscription')
                await send('01 01', '4100', force=True)
                await send('03 01', '4200', force=True)
                for sample in SAMPLES:
                    await send('02 01', sample)
                    await send('02 01', sample)  # duplicate down
                    await send('02 01', '0000')
                await send('02 01', '420000')  # complete three-byte report
                await send('02 01', '000000')
                await send('02 01', '4100')
                await send('02 01', '00')  # truncated, not release
                await send('02 01', '0000')
                await send('02 01', '420003')  # nonzero Button, unsupported
                await send('02 01', '0000')
                await send('02 01', '4100')
                await send('02 01', '0000')
                await send('02 01', 'fffe')  # invalidates a delayed single click
                await send('02 01', '0000')
                await send('02 01', '4300')
                await disconnect()  # no synthetic release on loss
        except NotTarget as refusal:
            reason = 'connection' if fault in ('unencrypted', 'wrong address') else fault
            if not fault or str(refusal) != reason or events:
                raise
            await disconnect()
            return str(refusal)
        expected_events = [[edge, int.from_bytes(bytes.fromhex(v), 'little')]
                           for v in SAMPLES for edge in ('down','up')]
        expected_events += [['down',66],['up',66],['down',65],['cancel',65],['cancel',None],
                            ['down',65],['up',65],['cancel',None],['down',67],['cancel',67]]
        if events != expected_events:
            raise AssertionError(f'unexpected synthetic edges: {events}')
        return {'events':events, 'valueHandle':handle}
    finally:
        await central.power_off()
        await remote.power_off()


async def main():
    result = await exercise()
    result['mode'] = 'virtual-only'
    result['rejected'] = {}
    for fault in ['unencrypted', 'wrong address', 'PnP ID', 'report map', 'Report 2 Input']:
        result['rejected'][fault] = await exercise(fault)
    print(json.dumps(result))


if __name__ == '__main__':
    asyncio.run(asyncio.wait_for(main(), timeout=35))
