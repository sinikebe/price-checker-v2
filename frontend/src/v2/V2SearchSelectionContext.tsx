import { createContext, useContext, useEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { useV2Basket } from "./V2BasketContext";
import { emptySearchSelection, selectionForBasket, sameCandidate, searchSelectionReducer,
  type SearchCandidate, type SearchSelectionState } from "./v2-search-selection";

export type SearchSelectionControls = SearchSelectionState & {
  locked: boolean;
  collecting: boolean;
  selected: (item: SearchCandidate) => boolean;
  choose: (items: SearchCandidate[], checked: boolean, suggestedName?: string) => void;
  rename: (name: string) => void;
  reset: () => boolean;
  beginCollection: () => () => void;
  addToBasket: (signedIn: boolean) => Promise<void>;
};
const Context = createContext<SearchSelectionControls | null>(null);

/** Lives above routes: changing criteria, opening a product or signing in keeps the pinned references. */
export function V2SearchSelectionProvider({ children }: { children: ReactNode }) {
  const basket = useV2Basket();
  const [state, dispatch] = useReducer(searchSelectionReducer, undefined, emptySearchSelection);
  const active = useRef<symbol | null>(null);
  const [collecting, setCollecting] = useState(false);
  const completed = useRef(false);
  const basketItems = useRef(basket.items);
  useEffect(() => { basketItems.current = basket.items; }, [basket.items]);
  async function addToBasket() {
    if (active.current || completed.current || !state.items.length || !state.name.trim()) return;
    if (!navigator.onLine) { dispatch({ type: "error", message: "Reconnectez-vous à Internet pour ajouter cette sélection." }); return; }
    dispatch({ type: "start" });
    try {
      const selection = selectionForBasket(state.items, state.name, basketItems.current);
      basket.add(selection); completed.current = true;
      dispatch({ type: "added", selection });
    } catch (reason) {
      dispatch({ type: "error", message: `${reason instanceof Error ? reason.message : "Ajout impossible."} Aucun groupe n’a été ajouté au panier. La sélection est conservée pour réessayer.` });
    }
  }
  const value: SearchSelectionControls = {
    ...state, collecting, busy: state.busy || collecting, locked: state.busy || collecting || state.added !== null,
    beginCollection: () => {
      const token = Symbol(); active.current = token; setCollecting(true);
      return () => { if (active.current === token) { active.current = null; setCollecting(false); } };
    },
    selected: item => state.items.some(saved => sameCandidate(saved, item)),
    choose: (items, checked, suggestedName = "") => dispatch({ type: "choose", items, checked, suggestedName }),
    rename: name => dispatch({ type: "name", name }),
    reset: () => {
      if (active.current) return false;
      completed.current = false; dispatch({ type: "reset" }); return true;
    },
    addToBasket,
  };
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useSearchSelection() {
  const value = useContext(Context);
  if (!value) throw new Error("useSearchSelection needs V2SearchSelectionProvider");
  return value;
}
