"""Locator-only domains must not silently become product/price adapters."""
import json

import pytest
from pydantic import ValidationError

from app.services.v2_extension_packages import BrowserPackage, read_package


def package(tmp_path):
    folder = tmp_path / "connectors" / "demo" / "extension"
    folder.mkdir(parents=True)
    manifest = {
        "manifest_version": 3, "version": "1.0.0", "permissions": [],
        "host_permissions": ["https://retail.example/*", "https://locator.example/*"],
        "background": {"service_worker": "worker.js"},
        "content_scripts": [{"matches": ["https://locator.example/*"], "js": ["chooser.js"]}],
    }
    (folder / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    for name in ("worker.js", "bridge.js", "chooser.js"):
        (folder / name).write_text("// test asset", encoding="utf-8")
    item = {"id": "demo", "version": "1.0.0", "extension": {
        "adapters": [{"id": "retail", "host": "retail.example", "retailer": "Retail", "channel": "drive"}],
        "locator_hosts": ["locator.example"],
        "files": ["manifest.json", "worker.js", "bridge.js", "chooser.js"], "bridge": ["bridge.js"],
    }}
    return item, manifest, folder


def test_locator_domain_is_packaged_without_becoming_a_price_adapter(tmp_path):
    item, _, _ = package(tmp_path)
    assert "chooser.js" in read_package(tmp_path, item)["files"]
    parsed = BrowserPackage.model_validate(item["extension"])
    assert [adapter.host for adapter in parsed.adapters] == ["retail.example"]
    assert parsed.locator_hosts == ["locator.example"]


def test_unlisted_domain_still_cannot_receive_content_scripts(tmp_path):
    item, manifest, folder = package(tmp_path)
    manifest["content_scripts"][0]["matches"] = ["https://other.example/*"]
    (folder / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    with pytest.raises(ValueError, match="Script de contenu"):
        read_package(tmp_path, item)


@pytest.mark.parametrize("domain", ["*", "*.example.com", "https://locator.example", "locator.example/private", "user@locator.example"])
def test_locator_hosts_are_explicit_domains_not_url_patterns(tmp_path, domain):
    item, _, _ = package(tmp_path)
    item["extension"]["locator_hosts"] = [domain]
    with pytest.raises(ValidationError):
        BrowserPackage.model_validate(item["extension"])
