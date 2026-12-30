"""A session introduces itself as the application it came from, or not at all."""

import pytest

from multogram_messenger.identity import platforms
from multogram_messenger.identity.addresses import normalize_url
from multogram_messenger.identity.profile import (
    IncompleteProfile, own_profile, profile_from_data,
)

DESKTOP = {'app_id': 2040, 'device_model': 'Desktop', 'system_version': 'Windows 10',
           'app_version': '5.1.7 x64', 'lang_pack': 'tdesktop', 'timezone_offset': 10800}


def test_values_are_taken_as_they_are():
    profile = profile_from_data(DESKTOP)
    assert (profile.api_id, profile.device_model, profile.system_version,
            profile.app_version) == (2040, 'Desktop', 'Windows 10', '5.1.7 x64')
    assert profile.platform == 'desktop' and profile.timezone_offset == 10800


@pytest.mark.parametrize('names', [
    ('api_id', 'device', 'sdk', 'app_version'),
    ('appId', 'deviceModel', 'systemVersion', 'appVersion'),
])
def test_other_spellings(names):
    profile = profile_from_data(dict(zip(names, (12345, 'Pixel 8', 'SDK 34', '11.0'))))
    assert (profile.api_id, profile.device_model, profile.system_version,
            profile.app_version) == (12345, 'Pixel 8', 'SDK 34', '11.0')


@pytest.mark.parametrize('name', ['app_id', 'device_model', 'system_version', 'app_version'])
def test_nothing_is_made_up(name):
    data = {k: v for k, v in DESKTOP.items() if k != name}
    with pytest.raises(IncompleteProfile, match=name):
        profile_from_data(data)


def test_unknown_application_is_generic():
    data = {**DESKTOP, 'app_id': 12345, 'lang_pack': ''}
    profile = profile_from_data(data)
    assert profile.platform == 'generic' and profile.lang_pack == ''


def test_language_pack_outranks_api_id():
    assert platforms.platform_of('ios', 2040).name == 'ios'
    assert platforms.platform_of('', 2040).name == 'desktop'


def test_locale_and_country():
    data = {k: v for k, v in DESKTOP.items() if k != 'timezone_offset'}
    profile = profile_from_data({**data, 'locale': 'es-CO', 'country': 'CO'})
    assert (profile.lang_code, profile.system_lang_code) == ('es', 'es-co')
    assert profile.timezone_offset == -5 * 3600


def test_own_sign_in_names_this_application():
    profile = own_profile(12345)
    assert profile.device_model == 'Multogram Messenger'
    assert profile.platform == 'generic' and profile.lang_pack == ''


@pytest.mark.parametrize('given, url', [
    ('host:80', 'socks5://host:80'),
    ('host:80:user:pass', 'socks5://user:pass@host:80'),
    ('user:p@ss@host:80', 'socks5://user:p@ss@host:80'),
    ('http://host:80', 'http://host:80'),
])
def test_proxy_addresses(given, url):
    assert normalize_url(given) == url


def test_proxy_password_stays_out_of_the_error():
    with pytest.raises(ValueError) as caught:
        normalize_url('host:80:secret')
    assert 'secret' not in str(caught.value)
