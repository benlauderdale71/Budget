# Budget HQ Pro for iOS

Generate the project on macOS with XcodeGen using `xcodegen generate --spec ios/project.yml`. The `BudgetHQ` scheme builds the native overview and WidgetKit extension. Configure an Apple development team for both targets and register the App Group `group.com.budgethqpro.ios`. The dashboard uses the existing website account and saves its mobile session in the device-only Keychain.

The `BudgetHQ-FinanceKit` scheme adds Apple Wallet access after Apple grants the managed FinanceKit capability for `com.budgethqpro.ios`. On a supported device, authorize Wallet access, choose an eligible account, review the posted items and export selected items as CSV. In Budget HQ Pro Import, choose the corresponding ledger account and preview the CSV before committing. The widget uses account and review counts only, and clears its snapshot when the app hides details or signs out.

Build and verify sign-in, sign-out, widget refresh, device-lock privacy, Wallet consent, access revocation and CSV reconciliation on macOS and on a provisioned iPhone before distribution. [Apple FinanceKit](https://developer.apple.com/financekit/) · [WidgetKit timelines](https://developer.apple.com/documentation/widgetkit/keeping-a-widget-up-to-date/)
