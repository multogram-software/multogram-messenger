"""Reading Telegram's sponsored messages, byte by byte as they are sent."""

import pytest

from multogram_messenger.messenger import sponsored
from multogram_messenger.telegram.tgnet.tl.primitives import TL, VECTOR_MAGIC

MESSAGE, EMPTY = 0x7DBF8673, 0x1839490F
BOLD, COLOR = 0xBD610BC9, 0xB54B5ACF


def vector(*items):
    return TL.int32(VECTOR_MAGIC) + TL.int32(len(items)) + b''.join(items)


def message(text='Big sale', flags=0, middle=b'', end=b''):
    return (TL.int32(MESSAGE) + TL.int32(flags) + TL.string(b'\x01\x02')
            + TL.string('https://t.me/shop') + TL.string('Shop') + TL.string(text)
            + middle + TL.string('OPEN') + end)


def answer(*messages, kind=0xFFDA656D, flags=0, numbers=()):
    return (TL.int32(kind) + TL.int32(flags) + b''.join(map(TL.int32, numbers))
            + vector(*messages) + vector() + vector())


def test_plain():
    assert sponsored.read_list(answer(message(), message('Second'))) == [
        {'random_id': '0102', 'url': 'https://t.me/shop', 'title': 'Shop', 'text': text,
         'text_html': '', 'button': 'OPEN', 'recommended': False,
         'sponsor_info': '', 'additional_info': ''}
        for text in ('Big sale', 'Second')]


@pytest.mark.parametrize('kind, flags, numbers', [
    (0xFFDA656D, 0b111, (10, 5, 10)), (0x9AA4CE9F, 0b1001, (10, 20))])
def test_both_layers(kind, flags, numbers):
    assert len(sponsored.read_list(
        answer(message(), kind=kind, flags=flags, numbers=numbers))) == 1


def test_everything_optional():
    bold = TL.int32(BOLD) + TL.int32(0) + TL.int32(3)
    color = TL.int32(COLOR) + TL.int32(3) + TL.int32(5) + TL.int64(77)
    flags = 1 << 1 | 1 << 5 | 1 << 7 | 1 << 8 | 1 << 13 | 1 << 15
    read, after = sponsored.read_list(answer(
        message('Big sale', flags, vector(bold) + color,
                TL.string('Shop Ltd') + TL.string('Licence 1') + TL.int32(5) + TL.int32(10)),
        message()))
    assert read['recommended'] and read['text_html'] == '<b>Big</b> sale'
    assert (read['sponsor_info'], read['additional_info']) == ('Shop Ltd', 'Licence 1')
    assert after['button'] == 'OPEN'


def test_unknown_parts_keep_the_rest():
    odd = message(flags=1 << 13, middle=TL.int32(0x12345678) + TL.int32(0))
    assert len(sponsored.read_list(answer(message(), odd))) == 1
    assert [m['text'] for m in sponsored.read_list(answer(odd, message('After')))] == ['After']
    assert sponsored.read_list(TL.int32(EMPTY)) == []
    assert sponsored.read_list(TL.int32(0x12345678)) == []
