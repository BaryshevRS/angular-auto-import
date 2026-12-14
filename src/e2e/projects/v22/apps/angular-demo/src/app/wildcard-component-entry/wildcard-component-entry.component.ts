import { Component } from '@angular/core';
import { FixtureKitIconModule } from '@fixture/kit/components/icon';
import { FixtureKitShadowModule } from '@fixture/kit/components/shadow/shadow.module';

@Component({
  selector: 'app-wildcard-component-entry',
  imports: [FixtureKitIconModule, FixtureKitShadowModule],
  templateUrl: './wildcard-component-entry.component.html',
})
export class WildcardComponentEntryComponent {}
