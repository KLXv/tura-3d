/* Túra 3D — js/config.js: deployment settings (loaded before every other script).
 *
 * esriKey (kabai.maps.arcgis.com, item "Tura 3D web", expires 2027-12-18; referrers klxv.github.io + tura3d.lofo.ro + localhost:8765): an ArcGIS Location Platform API key (Esri World Imagery + place labels).
 *   This key is PUBLIC by design (every visitor's browser sends it): create it with only the
 *   "Basemaps → Static basemap tiles" privilege, restrict it to the site's HTTPS address
 *   (referrer), keep pay-as-you-go OFF (then the free 2 million tiles/month cannot cost money),
 *   and renew it before it expires (max. 1 year).
 *   Empty → the app uses the free EOxCloudless 2016 satellite layer (CC BY 4.0, ~10 m, blurrier).
 *   Without a key the keyless Esri service is NOT used: Esri's terms do not allow it in a public app.
 */
window.T3_CONFIG = Object.assign({
  esriKey: 'AAPTalcpbQRxBn3C-YDZTfsA1Xg..Um3Xn7Bjay7DYKS88wsXJznVDPRA6hHvCWojZWSMicWuE7BBtmHDw9wPgqQB9N9phrZh6mIz_wLKYtpu1D9c1AFZbxGoUiEyTxRRlYCwu_D9dEnVKXIFeij7JiMVs10HI3YBA0iAITfxKUE4VcJtOZ7uf5sBsUVytGwQcuvuqCY3YenZA_Kmxk6H_O5ZJzZTM0oxgfFZGY0KHPWDfuWd2Wj2kf62uA7wkpdZjfrya9m0vx8BMEBvhHORQUM.AT1_Nw3Xy5Xf',
}, window.T3_CONFIG); // a value set before this file (tests) wins
