import {test,expect} from '@playwright/test';

test('a separate browser accepts a project invitation and can switch to its personal space', async ({page, browser}) => {
 const project = 'Proyecto compartido QA';
 const invited = 'sharing-guest@example.test';
 await page.goto('/');
 await page.getByLabel(/correo/i).fill('sharing-browser@example.test');
 await page.getByLabel(/contraseña/i).fill('Sharing-QA-fictional-2026!');
 await page.getByRole('button', {name:/entrar|iniciar sesión/i}).click();
 await expect(page.getByRole('heading', {name:'Tareas',exact:true})).toBeVisible();
 const personalTask = page.getByRole('textbox', {name:/captura rápida/i});
 await personalTask.fill('Tarea personal QA');
 await personalTask.press('Enter');
 await expect(personalTask).toHaveValue('');

 await page.goto('/projects');
 await page.getByRole('button', {name:'Nuevo proyecto compartido',exact:true}).click();
 await page.getByLabel('Nombre del proyecto',{exact:true}).fill(project);
 await page.getByRole('button', {name:'Crear proyecto compartido',exact:true}).click();
 await expect(page.getByRole('heading',{name:project,exact:true})).toBeVisible();
 const sharedTaskTitle = 'Tarea compartida QA';
 const sharedTask = page.getByRole('textbox',{name:'Nueva tarea del proyecto',exact:true});
 await sharedTask.fill(sharedTaskTitle);
 await sharedTask.press('Enter');
 await expect(sharedTask).toHaveValue('');
 await page.getByLabel('Correo de la persona invitada',{exact:true}).fill(invited);
 await page.getByRole('button',{name:'Generar invitación',exact:true}).click();
 const link = page.getByLabel(`Enlace para ${invited}`,{exact:true});
 await expect(link).toHaveValue(/#invitacion=/);
 const invitation = await link.inputValue();

 const guestContext = await browser.newContext();
 try {
  const guest = await guestContext.newPage();
  await guest.goto(invitation);
  await guest.getByLabel('Nombre visible',{exact:true}).fill('Colaboradora QA');
  await guest.getByLabel('Correo electrónico',{exact:true}).fill(invited);
  await guest.getByLabel('Contraseña',{exact:true}).fill('Sharing-Guest-fictional-2026!');
  await guest.getByRole('button',{name:'Aceptar invitación',exact:true}).click();
  await expect(guest.getByRole('heading',{name:project,exact:true})).toBeVisible();
  await expect(guest).not.toHaveURL(/#invitacion=/);
  await guest.reload();
  await expect(guest.getByRole('heading',{name:project,exact:true})).toBeVisible();
  await expect(guest.getByText('Tarea personal QA',{exact:true})).toHaveCount(0);
  const taskStatus = guest.getByLabel(`Estado de ${sharedTaskTitle}`,{exact:true});
  await taskStatus.selectOption('in_progress');
  await expect(taskStatus).toHaveValue('in_progress');
  await page.reload();
  await expect(page.getByLabel(`Estado de ${sharedTaskTitle}`,{exact:true})).toHaveValue('in_progress');

  const selector = guest.getByLabel('Cambiar espacio',{exact:true});
  await selector.selectOption({label:'Mi espacio personal'});
  await expect(guest.getByRole('heading',{name:project,exact:true})).toHaveCount(0);
  await selector.selectOption({label:project});
  await expect(guest.getByRole('heading',{name:project,exact:true})).toBeVisible();
 } finally {
  await guestContext.close();
 }
});
