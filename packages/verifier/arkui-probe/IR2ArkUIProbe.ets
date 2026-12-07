// IR2 HarmonyOS ArkUI Runtime Probe (Stage Model, API 10+)
// Collects exact ComponentInfo geometry + full $attrs style properties + clean component snapshot
// and serializes to the IR2 RuntimeSnapshot JSON format.

import { componentUtils, componentSnapshot } from '@kit.ArkUI';
import { util } from '@kit.ArkTS';

export interface IR2RawNodeCapture {
  irId: string;
  bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  inspectorAttrs: Record<string, Object>;
}

export interface IR2RawCaptureBundle {
  platform: 'harmonyos';
  stateName: string;
  viewport: { width: number; height: number };
  nodes: IR2RawNodeCapture[];
  screenshotBase64?: string;
}

export class IR2ArkUIProbe {
  static captureNode(uiContext: UIContext, irId: string, rootX: number, rootY: number): IR2RawNodeCapture | null {
    const key = `ir_${irId}`;
    try {
      const rect: componentUtils.ComponentInfo = uiContext.getComponentUtils().getRectangleById(key);
      const rawInspector = getInspectorByKey(key);
      const parsed = JSON.parse(rawInspector) as Record<string, Object>;
      const attrs = (parsed['$attrs'] as Record<string, Object>) || {};

      return {
        irId,
        bounds: {
          x: uiContext.px2vp(rect.windowOffset.x - rootX),
          y: uiContext.px2vp(rect.windowOffset.y - rootY),
          width: uiContext.px2vp(rect.size.width),
          height: uiContext.px2vp(rect.size.height)
        },
        inspectorAttrs: attrs
      };
    } catch (_err) {
      return null;
    }
  }

  static async captureSnapshot(
    uiContext: UIContext,
    rootIrId: string,
    irIds: string[],
    stateName: string = 'default'
  ): Promise<IR2RawCaptureBundle> {
    const rootRect = uiContext.getComponentUtils().getRectangleById(`ir_${rootIrId}`);
    const rootX = rootRect.windowOffset.x;
    const rootY = rootRect.windowOffset.y;

    const nodes: IR2RawNodeCapture[] = [];
    for (const id of irIds) {
      const cap = IR2ArkUIProbe.captureNode(uiContext, id, rootX, rootY);
      if (cap) nodes.push(cap);
    }

    let screenshotBase64: string | undefined = undefined;
    try {
      const pixelMap = await componentSnapshot.get(`ir_${rootIrId}`);
      const buf = new ArrayBuffer(pixelMap.getPixelBytesNumber());
      await pixelMap.readPixelsToBuffer(buf);
      const helper = new util.Base64Helper();
      screenshotBase64 = helper.encodeToStringSync(new Uint8Array(buf));
    } catch (_err) {
      // Optional snapshot fallback via hdc shell snapshot_display
    }

    return {
      platform: 'harmonyos',
      stateName,
      viewport: {
        width: uiContext.px2vp(rootRect.size.width),
        height: uiContext.px2vp(rootRect.size.height)
      },
      nodes,
      screenshotBase64
    };
  }
}
