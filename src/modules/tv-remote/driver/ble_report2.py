"""G9N9N 011B receiver experiment. Only accepts an existing, authorized
encrypted Bumble connection. Does not open a radio, pair, or inject input.
"""
from contextlib import asynccontextmanager
from hashlib import sha256

from bumble import gatt
from bumble.device import Peer


MAP_SHA256 = 'bcd931afca390476e92dc2ca6cd70d9130b5ba5cca726bd52741394f16b1b93d'
PNP_ID = bytes.fromhex('02 d1 18 50 94 1b 01')
USAGES = frozenset((0x42, 0x43, 0x44, 0x45, 0x41, 0x224, 0x223, 0xE2,
                    0xE9, 0xEA, 0x77, 0x78, 0x19E, 0x189))


class NotTarget(Exception):
    """The peer or selected service does not match the verified fixture."""


def only(items, field):
    items = list(items)
    if len(items) != 1:
        raise NotTarget(field)
    return items[0]


def matches(connection, expected):
    return (connection.is_encrypted and connection.peer_address == expected
            and connection.peer_address.address_type == expected.address_type
            and connection.device.connections.get(connection.handle) is connection)


async def select_report(peer):
    """Handles may change. Match UUIDs, PnP, exact Map and reference, not order."""
    services = await peer.discover_services()
    info = only((s for s in services if s.uuid == gatt.GATT_DEVICE_INFORMATION_SERVICE), 'device info')
    attrs = await peer.discover_characteristics(service=info)
    pnp = only((c for c in attrs if c.uuid == gatt.GATT_PNP_ID_CHARACTERISTIC), 'PnP ID')
    if await peer.read_value(pnp) != PNP_ID:
        raise NotTarget('PnP ID')
    hid = only((s for s in services if s.uuid == gatt.GATT_HUMAN_INTERFACE_DEVICE_SERVICE), 'HID service')
    chars = await peer.discover_characteristics(service=hid)
    report_map = only((c for c in chars if c.uuid == gatt.GATT_REPORT_MAP_CHARACTERISTIC), 'report map')
    data = await peer.read_value(report_map)
    if len(data) != 214 or sha256(data).hexdigest() != MAP_SHA256:
        raise NotTarget('report map')
    candidates = []
    for char in chars:
        if char.uuid != gatt.GATT_REPORT_CHARACTERISTIC:
            continue
        descriptors = await char.discover_descriptors()
        reference = only((d for d in descriptors if d.type == gatt.GATT_REPORT_REFERENCE_DESCRIPTOR), '2908')
        if await peer.read_value(reference) != b'\x02\x01':
            continue
        if not char.properties & gatt.Characteristic.Properties.NOTIFY:
            raise NotTarget('notify')
        only((d for d in descriptors if d.type == gatt.GATT_CLIENT_CHARACTERISTIC_CONFIGURATION_DESCRIPTOR), '2902')
        candidates.append(char)
    return only(candidates, 'Report 2 Input')


class Edges:
    """Only single Consumer usages. Missing bytes can never confirm a release."""
    def __init__(self, emit):
        self.emit = emit
        self.held = None
        self.blocked = False
        self.closed = False

    def cancel(self):
        previous, self.held = self.held, None
        self.blocked = True
        # Even between presses, a single-click timer can still be armed.
        self.emit('cancel', previous)

    def close(self, *_):
        if self.closed:
            return
        self.closed = True
        self.cancel()

    def receive(self, value):
        if self.closed:
            return
        # 2908 supplies the ID separately. A third byte is the Button selector,
        # not a report ID or a bitmap. Don't guess at mixed presses.
        if len(value) not in (2, 3) or (len(value) == 3 and value[2] != 0):
            self.cancel()
            return
        usage = int.from_bytes(value[:2], 'little')
        if usage == 0:
            previous, self.held = self.held, None
            self.blocked = False
            if previous is not None:
                self.emit('up', previous)
        elif usage not in USAGES or (self.held is not None and usage != self.held):
            self.cancel()
        elif self.held is None and not self.blocked:
            self.held = usage
            self.emit('down', usage)


@asynccontextmanager
async def watch(connection, expected, emit):
    """Subscribe to one verified input only. Caller owns radio and link lifetime."""
    if not matches(connection, expected):
        raise NotTarget('connection')
    report = await select_report(Peer(connection))
    if not matches(connection, expected):
        raise NotTarget('connection changed')
    edges = Edges(emit)
    def receive(value):
        if not matches(connection, expected):
            edges.close()
            return
        edges.receive(value)
    connection.on('disconnection', edges.close)
    try:
        await report.subscribe(receive)
        if not matches(connection, expected) or edges.closed:
            raise NotTarget('subscription lost')
        yield report.handle
    finally:
        connection.remove_listener('disconnection', edges.close)
        try:
            edges.close()
        finally:
            if matches(connection, expected):
                await report.unsubscribe(receive)
