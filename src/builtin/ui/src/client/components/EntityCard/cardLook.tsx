import { createContext, type ReactNode, useContext, useMemo } from 'react';

/** What the cards around here have in common, so that a page says it once for its shelves, its grid and its list. */
export type CardLook = {
  /** A picture's width over its height: 1 for a square, 4/5 for a portrait. */
  aspect: number;
  /** How wide a card is to an ordinary one: 1.24 where the pictures are landscapes. */
  size: number;
  /**
   * How a card says what kind of thing it is: not at all on a page of one kind; by the ground its
   * words stand on, in the kind's colour; and by the kind's name before its facts too, where kinds
   * stand side by side.
   */
  kinds: 'none' | 'ground' | 'word';
};

const CardLookContext = createContext<CardLook>({ aspect: 1, size: 1, kinds: 'none' });

export const useCardLook = (): CardLook => useContext(CardLookContext);

/** Changes the look of the cards inside; what is not given stays as it is around it. */
export function CardLookProvider({ aspect, size, kinds, children }: Partial<CardLook> & { children: ReactNode }) {
  const around = useCardLook();
  const look = useMemo(() => ({ aspect: aspect ?? around.aspect, size: size ?? around.size, kinds: kinds ?? around.kinds }), [around, aspect, size, kinds]);
  return <CardLookContext.Provider value={look}>{children}</CardLookContext.Provider>;
}
