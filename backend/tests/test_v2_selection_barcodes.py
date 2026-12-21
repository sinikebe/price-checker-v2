"""Large, explicit EAN selections retain their identity without creating product records."""

import pytest
from pydantic import ValidationError

from app.api.v2.selections import Selection, member_counts, selection_where
from app.api.v2.shared_baskets import SelectionLine


def test_large_ean_snapshot_and_shared_spec_preserve_all_identifiers():
    codes = [str(3000000000000 + index) for index in range(250)]
    selection = Selection(name="Ma sélection", barcodes=codes)
    assert selection.include == []
    assert selection.barcodes == codes
    line = SelectionLine(kind="selection", name=selection.name, **selection.spec())
    assert line.spec()["barcodes"] == codes
    # EAN/GTIN forms of the same reference count only once, keeping the first spelling.
    assert Selection(name="x", barcodes=["3017620422003", "03017620422003"]).barcodes == ["3017620422003"]


@pytest.mark.parametrize("spec", [
    {"include": []}, {"barcodes": []}, {"barcodes": ["not a barcode"]},
    {"barcodes": [" 3017620422003 "]}, {"barcodes": ["3017620422003"] * 10001},
    {"include": [{"group": "Mayonnaise"}] * 21},
])
def test_empty_invalid_or_oversized_selections_are_rejected(spec):
    with pytest.raises(ValidationError):
        Selection(name="Test", **spec)


def test_barcode_membership_combines_with_existing_members_exclusions_and_words():
    selection = Selection(name="x", include=[{"product": 12}], barcodes=["3017620422003"],
                          exclude=[{"group": "À exclure"}], words=["bio"])
    params = []
    sql = selection_where(selection, params, {12: 25})
    assert "p.id=$1 OR p.id IN" in sql
    assert "ANY($2::text[])" in sql
    assert "COALESCE(m.to_id,ref.id)" in sql
    assert "AND NOT" in sql and "strpos" in sql
    assert params == [25, ["03017620422003"], "a exclure", "bio"]
    assert "3017620422003" not in sql


@pytest.mark.asyncio
async def test_barcode_only_selection_has_no_empty_member_count_query():
    class NoQuery:
        async def fetchrow(self, *_args):
            pytest.fail("No empty SELECT should be sent")
    assert await member_counts(NoQuery(), Selection(name="x", barcodes=["3017620422003"]), {}) == []
