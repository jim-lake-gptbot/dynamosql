type Leading<T extends readonly unknown[]> = T extends readonly [
  ...infer Init,
  unknown,
]
  ? T | Leading<Init>
  : T;
type V = readonly [number, string | null, bigint];
interface Bound<T extends readonly unknown[]> {
  readonly values: Leading<T>;
  readonly inclusive: boolean;
}
declare function range(lower?: Bound<V>, upper?: Bound<V>): void;
range({ values: [1, 'x'], inclusive: false }, { values: [1], inclusive: true });
range({ values: [], inclusive: true });
range(
  { values: [1, null], inclusive: false },
  { values: [1, null, 5n], inclusive: true }
);
// @ts-expect-error wrong type for second column
range({ values: [1, 2], inclusive: true });
// @ts-expect-error too long
range({ values: [1, 'x', 5n, 1], inclusive: true });
type Wide = Leading<
  readonly [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ]
>;
const w: Wide = [1, 2, 3];
void w;
