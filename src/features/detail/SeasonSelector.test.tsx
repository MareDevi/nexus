import { t } from "nsh/i18n";
import { expect, open, test, type LayoutTreeNode } from "nsh/test";

function findNodeByTestId(nodes: LayoutTreeNode[], testID: string): LayoutTreeNode | null {
  for (const node of nodes) {
    if (node.testID === testID) return node;
    const found = findNodeByTestId(node.children, testID);
    if (found) return found;
  }
  return null;
}

function maxRightEdge(node: LayoutTreeNode): number {
  let maxRight = node.frame.x + node.frame.width;
  if (node.clipped || node.type === "scroll") return maxRight;
  for (const child of node.children) {
    maxRight = Math.max(maxRight, maxRightEdge(child));
  }
  return maxRight;
}

test("SeasonSelector switches to Select dropdown when there are many seasons and never overflows", async () => {
  const app = await open("./SeasonSelector.fixture.tsx", {
    width: 1280,
    height: 720,
  });

  const tree = app.layoutTree();
  const leftCol = findNodeByTestId(tree, "left-column");
  const rightCol = findNodeByTestId(tree, "right-column");
  expect(leftCol).not.toBeNull();
  expect(rightCol).not.toBeNull();

  const leftRightEdge = leftCol!.frame.x + leftCol!.frame.width;
  const rightStartEdge = rightCol!.frame.x;
  const shelfContentMaxRight = maxRightEdge(leftCol!);

  expect(shelfContentMaxRight).toBeLessThanOrEqual(leftRightEdge + 1);
  expect(shelfContentMaxRight).toBeLessThanOrEqual(rightStartEdge);

  // Many seasons (25) renders a compact dropdown showing the active season (Season 12),
  // not all 25 inline buttons.
  const texts = app.texts();
  expect(texts).toContain(t("detail.seasonNumber", { number: 12 }));
  expect(texts).not.toContain(t("detail.seasonNumber", { number: 25 }));

  // Few seasons (4) still renders inline pill buttons including Specials.
  expect(texts).toContain(t("detail.seasonNumber", { number: 1 }));
  expect(texts).toContain(t("detail.seasonNumber", { number: 2 }));
  expect(texts).toContain(t("detail.seasonNumber", { number: 3 }));
  expect(texts).toContain(t("detail.specials"));

  // Clicking an inline pill button updates the active season.
  await app.press(t("detail.specials"));
  expect(app.texts()).toContain("Active few: 0");

  // Opening the many-seasons dropdown and picking Season 25 updates the active season.
  await app.press(t("detail.seasonNumber", { number: 12 }));
  await app.press(t("detail.seasonNumber", { number: 25 }));
  expect(app.texts()).toContain("Active many: 25");
});

test("SeasonSelector stays within narrow left column even with inline pills", async () => {
  const app = await open("./SeasonSelector.fixture.tsx", {
    width: 680,
    height: 720,
  });

  const tree = app.layoutTree();
  const leftCol = findNodeByTestId(tree, "left-column");
  const rightCol = findNodeByTestId(tree, "right-column");
  expect(leftCol).not.toBeNull();
  expect(rightCol).not.toBeNull();

  const leftRightEdge = leftCol!.frame.x + leftCol!.frame.width;
  const rightStartEdge = rightCol!.frame.x;
  const shelfContentMaxRight = maxRightEdge(leftCol!);

  expect(shelfContentMaxRight).toBeLessThanOrEqual(leftRightEdge + 1);
  expect(shelfContentMaxRight).toBeLessThanOrEqual(rightStartEdge);
});
