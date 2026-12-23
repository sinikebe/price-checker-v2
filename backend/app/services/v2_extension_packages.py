"""Static assets explicitly published by an installed browser connector. Never run its code."""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

AssetName = Annotated[str, Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,80}\.(js|css|html|json)$")]
Domain = Annotated[str, Field(pattern=r"^([a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$", max_length=200)]


class Outlet(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    key: str = Field(pattern=r"^[a-zA-Z0-9_-]{1,100}$")
    name: str = Field(min_length=1, max_length=200)
    city: str = Field(min_length=1, max_length=200)
    postal_code: str = Field(min_length=1, max_length=20)


class Adapter(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    id: str = Field(pattern=r"^[a-z][a-z0-9_-]{1,49}$")
    retailer: str = Field(min_length=1, max_length=100)
    host: Domain
    stores: list[Outlet] = Field(default_factory=list, max_length=200)
    channel: Literal["drive", "in_store", "delivery"]


class BrowserPackage(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    adapters: list[Adapter] = Field(min_length=1, max_length=30)
    # Domains used only for the settings store chooser do not advertise price-reading adapters.
    locator_hosts: list[Domain] = Field(default_factory=list, max_length=30)
    files: list[AssetName] = Field(min_length=2, max_length=50)
    bridge: list[AssetName] = Field(min_length=1, max_length=10)
    bookmarklet: bool = False
    minimum_version: str | None = Field(default=None, pattern=r"^[0-9]+\.[0-9]+\.[0-9]+$", max_length=32)
    conflicts: list[Annotated[str, Field(pattern=r"^[a-z][a-z0-9_-]{1,63}$")]] = Field(default_factory=list, max_length=30)

    @model_validator(mode="after")
    def check_package(self):
        if len({a.id for a in self.adapters}) != len(self.adapters):
            raise ValueError("Identifiant d’adaptateur répété.")
        names = {name.lower() for name in self.files}
        if (len(names) != len(self.files) or "manifest.json" not in self.files
                or "instance.js" in names or not set(self.bridge) <= set(self.files)
                or any(not name.endswith(".js") for name in self.bridge)):
            raise ValueError("Liste de fichiers de l’extension invalide.")
        return self


def _asset(root: Path, identifier: str, name: str) -> str:
    if not re.fullmatch(r"[a-z][a-z0-9_-]{1,63}", identifier):
        raise ValueError("Identifiant de connecteur invalide.")
    directory = root / "connectors" / identifier / "extension"
    path = directory / name
    # The identifier and all filenames are single, validated path components. Check
    # each directory too: a symlink inside a checkout could expose a sibling's files.
    if (any(p.is_symlink() for p in (root / "connectors", directory.parent, directory, path))
            or not path.is_file() or path.stat().st_size > 256_000):
        raise ValueError(f"Fichier d’extension absent ou invalide pour {identifier}.")
    return path.read_text(encoding="utf-8")


def read_package(root: Path, item: dict) -> dict:
    """Only these files may go to the browser. Never walk or archive a repository."""
    try:
        package = BrowserPackage.model_validate(item.get("extension"))
    except ValidationError as exc:
        raise ValueError("Description de l’extension invalide.") from exc
    if package.minimum_version and tuple(map(int, package.minimum_version.split("."))) > tuple(map(int, item["version"].split("."))):
        raise ValueError("Version minimale supérieure à la version proposée.")
    files = {}
    total = 0
    for name in package.files:
        content = _asset(root, item["id"], name)
        total += len(content.encode())
        if total > 1_000_000:
            raise ValueError("Extension trop volumineuse.")
        files[name] = content
    manifest = json.loads(files["manifest.json"])
    origins = {f"https://{host}/*" for host in {a.host for a in package.adapters} | set(package.locator_hosts)}
    if (not isinstance(manifest, dict) or manifest.get("manifest_version") != 3
            or manifest.get("version") != item["version"]
            or not isinstance(manifest.get("host_permissions"), list)
            or not all(isinstance(host, str) for host in manifest["host_permissions"])
            or set(manifest["host_permissions"]) != origins
            or any(key in manifest for key in ("externally_connectable", "update_url",
                                              "web_accessible_resources", "devtools_page"))
            or manifest.get("optional_host_permissions") or manifest.get("optional_permissions")
            or not isinstance(manifest.get("permissions", []), list)
            or not all(p in ("storage", "activeTab") for p in manifest.get("permissions", []))
            or not isinstance(manifest.get("background"), dict)
            or manifest["background"].get("service_worker") not in package.files
            or not isinstance(manifest.get("content_scripts"), list)):
        raise ValueError("Manifeste Chromium invalide ou autorisations non prises en charge.")
    background = manifest["background"].get("scripts", [])
    if not isinstance(background, list) or not all(
            isinstance(name, str) and name.endswith(".js") and (name in package.files or name == "instance.js")
            for name in background):
        raise ValueError("Scripts d’arrière-plan invalides.")
    for script in manifest["content_scripts"]:
        if (not isinstance(script, dict) or not isinstance(script.get("matches"), list)
                or not all(isinstance(host, str) and host in origins for host in script["matches"])
                or not isinstance(script.get("js"), list)
                or not all(name in package.files for name in script["js"])):
            raise ValueError("Script de contenu de l’extension invalide.")
    return {"id": item["id"], "version": item["version"], "bridge": package.bridge, "files": files}


def read_bookmarklet(root: Path, item: dict) -> dict:
    """The optional capture tool is distributed as text, never executed by the app."""
    script = _asset(root, item["id"], "bookmarklet-capture.js")
    retailers = json.loads(_asset(root, item["id"], "capture-retailers.json"))
    if ('"__V2_CAPTURE_URL__"' not in script or not isinstance(retailers, list)
            or len(retailers) > 100 or any(
                not isinstance(r, dict) or not isinstance(r.get("domain"), str)
                or not re.fullmatch(r"[a-z0-9.-]{1,200}", r["domain"])
                or not isinstance(r.get("name"), str) or not 1 <= len(r["name"]) <= 100
                for r in retailers)):
        raise ValueError("Favori de capture invalide.")
    return {"id": item["id"], "version": item["version"], "script": script,
            "retailers": [{"domain": r["domain"], "name": r["name"],
                           "verifiedFixture": bool(r.get("verifiedFixture"))} for r in retailers]}
