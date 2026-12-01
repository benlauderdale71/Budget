# Budget HQ Pro for iOS

Generate the project on macOS with XcodeGen using `xcodegen generate --spec ios/project.yml`. The `BudgetHQ` scheme builds the native overview and WidgetKit extension. Configure an Apple development team for both targets and register the App Group `group.com.budgethqpro.ios`. The dashboard uses the existing website account and saves its mobile session in the device-only Keychain.

The `BudgetHQ-FinanceKit` scheme adds Apple Wallet access after Apple grants the managed FinanceKit capability for `com.budgethqpro.ios`. On a supported iPhone, authorize Wallet, choose a source and ledger account, preview the posted rows, then confirm which to import. Export as CSV and use web Import to resolve possible matches or transfers. The widget uses account and review counts only, and clears its snapshot when the app hides details, changes households or signs out.

The GitHub iOS build checks both schemes without signing. Verify sign-in, sign-out, widget refresh, device-lock privacy, Wallet consent, access revocation and ledger reconciliation on a provisioned iPhone before distribution. [Apple FinanceKit](https://developer.apple.com/financekit/) · [WidgetKit timelines](https://developer.apple.com/documentation/widgetkit/keeping-a-widget-up-to-date/)
