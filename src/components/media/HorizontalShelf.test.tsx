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

test("HorizontalShelf keeps wide action content and nav buttons within the left column", async () => {
  const app = await open("./HorizontalShelf.overflow.fixture.tsx", {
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
});
