export type DashboardSection<T> =
  | { status: "loaded"; value: T }
  | { status: "error"; error: unknown };

async function loadSection<T>(load: () => Promise<T>): Promise<DashboardSection<T>> {
  try {
    return { status: "loaded", value: await load() };
  } catch (error) {
    return { status: "error", error };
  }
}

export async function loadHostDashboardSections<M, E, G, W>(loaders: {
  machines: () => Promise<M>;
  earnings: () => Promise<E>;
  games: () => Promise<G>;
  wallet: () => Promise<W>;
}) {
  const [machines, earnings, games, wallet] = await Promise.all([
    loadSection(loaders.machines),
    loadSection(loaders.earnings),
    loadSection(loaders.games),
    loadSection(loaders.wallet),
  ]);
  return { machines, earnings, games, wallet };
}
