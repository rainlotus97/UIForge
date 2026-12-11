import { preferences } from '@kit.ArkData';

@Entry
@Component
struct Settings {
  @State private mode: string = 'Loading';
  @State private availability: string = 'Loading';
  private store?: preferences.Preferences;

  async aboutToAppear(): Promise<void> {
    try {
      this.store = await preferences.getPreferences(this.getUIContext().getHostContext()!, { name: 'delivery-pilot' });
      this.mode = (await this.store.get('mode', 'off')) as string;
      this.availability = 'Ready';
    } catch {
      this.availability = 'Storage unavailable';
    }
  }

  private async save(mode: string): Promise<void> {
    if (!this.store) return;
    try {
      await this.store.put('mode', mode);
      await this.store.flush();
      this.mode = mode;
      this.availability = 'Saved';
    } catch {
      this.availability = 'Save failed';
    }
  }

  build() {
    Column({ space: 16 }) {
      Text('Alert settings').fontSize(28).fontWeight(FontWeight.Bold)
      Text('Mode: ' + this.mode).id('current-mode').fontSize(22)
      Button('All alerts').id('mode-all').onClick(() => { this.save('all'); })
      Button('Off').id('mode-off').onClick(() => { this.save('off'); })
      Text(this.availability).id('save-state')
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
    .padding(24)
  }
}
