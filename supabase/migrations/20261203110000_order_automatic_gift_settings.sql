CREATE TABLE public.or_automatic_gift_settings (
  id integer PRIMARY KEY CHECK (id = 1),
  version integer NOT NULL DEFAULT 1,
  rules jsonb NOT NULL CHECK (jsonb_typeof(rules) = 'array')
);

ALTER TABLE public.or_automatic_gift_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.or_automatic_gift_settings FROM anon, authenticated;
GRANT SELECT, UPDATE (rules, version) ON public.or_automatic_gift_settings TO authenticated;
GRANT ALL ON public.or_automatic_gift_settings TO service_role;

CREATE POLICY automatic_gift_settings_read
ON public.or_automatic_gift_settings FOR SELECT TO authenticated USING (true);

CREATE POLICY automatic_gift_settings_update
ON public.or_automatic_gift_settings FOR UPDATE TO authenticated
USING (EXISTS (
  SELECT 1 FROM public.us_users u
  WHERE u.id = auth.uid() AND u.role IN ('superadmin', 'admin', 'admin-tr', 'sales-pump', 'admin-pump')
))
WITH CHECK (EXISTS (
  SELECT 1 FROM public.us_users u
  WHERE u.id = auth.uid() AND u.role IN ('superadmin', 'admin', 'admin-tr', 'sales-pump', 'admin-pump')
));

INSERT INTO public.or_automatic_gift_settings (id, rules) VALUES (1, '[
  {"name":"เชือกคละสีสำหรับ TUBE","enabled":true,"kind":"category","basis":"unit","channels":[],"matches":[
    {"source":"TUBE","giftCode":"110000025","giftName":"เชือกคละสี 10 เส้น","quantity":1}
  ]},
  {"name":"กบเหลา JUMBO","enabled":true,"kind":"product","basis":"unit","channels":[],"matches":[
    {"source":"110000104,110000105,110000109,110000110,110000119","giftCode":"110000121","giftName":"กบเหลา JUMBO","quantity":1}
  ]},
  {"name":"หมึกแฟลชพลาสติก","enabled":true,"kind":"ink","basis":"line","channels":[],"matches":[
    {"source":"พลาสติกดำ","giftCode":"110000321","giftName":"หมึกแฟลชพลาสติก 5 ml. (ดำ)","quantity":1},
    {"source":"พลาสติกเขียว","giftCode":"110000320","giftName":"หมึกแฟลชพลาสติก 5 ml. (เขียว)","quantity":1},
    {"source":"พลาสติกแดง","giftCode":"110000322","giftName":"หมึกแฟลชพลาสติก 5 ml. (แดง)","quantity":1},
    {"source":"พลาสติกน้ำเงิน","giftCode":"110000323","giftName":"หมึกแฟลชพลาสติก 5 ml. (น้ำเงิน)","quantity":1}
  ]}
]'::jsonb);
