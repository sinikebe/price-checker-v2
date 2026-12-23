"""The demo uses the same selection representation as a shared basket."""

import pytest

from app.api.v2.demo_basket import DemoBasket, _items, _refs


@pytest.mark.parametrize("barcodes", [[], ["3560070937059"]])
def test_demo_selection_omits_empty_barcodes_and_preserves_nonempty_ones(barcodes):
    selection = {"kind": "selection", "name": "Sauces", "include": [{"group": "Mayonnaise"}],
                 "exclude": [{"group": "Ketchup"}], "words": ["nature"], "barcodes": barcodes}
    payload = DemoBasket(title="Démo", lines=[{"line": selection, "disabled": True}])
    refs = list(_refs(payload.lines))
    items = _items(payload.lines, refs, {"lines": [{"product_ids": []}], "products": {}})
    expected = {**selection, "disabled": True}
    if not barcodes:
        expected.pop("barcodes")
    assert items == [expected]
